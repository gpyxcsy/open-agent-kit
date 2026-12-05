"""Retention, archive maintenance, and authorized DSH V4 session imports."""
import argparse
import json
from pathlib import Path

from mcp_hub.mcp_server import build_service, data_dir
from mcp_hub.rag_mem_service import Principal


def run_retention_prune(service, user_ids):
    # An in-process maintenance caller can drain the same live service's queue.
    service.flush_context_archive(zone='context')
    users = set(user_ids)
    users.update(row['user_id'] for row in service.config_store.list_profiles())
    metadata = getattr(service.memory, 'metadata', service.memory)
    users.update(metadata.list_users())
    totals = {'users': len(users), 'deleted': 0, 'promoted': 0, 'protected': 0}
    for user in sorted(users):
        zones = {item.zone for item in service.memory.list_items(user)}
        for zone in sorted(zones):
            result = service.run_retention_prune(Principal(user, user), zone=zone)
            totals['deleted'] += len(result['deleted'])
            totals['promoted'] += len(result['promoted'])
            totals['protected'] += result['protected']
    return totals


def _parser():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--data-dir', type=Path)
    parser.add_argument('--user-id', action='append', default=[])
    commands = parser.add_subparsers(dest='command')
    distill = commands.add_parser('distill-sessions', help='Scan only consented DSH V4 session exports.')
    distill.add_argument('--data-dir', type=Path, default=argparse.SUPPRESS)
    distill.add_argument('--sessions-root', type=Path, required=True)
    distill.add_argument('--ownership-file', type=Path, required=True,
                         help='Trusted JSON map: relative log path → {session_id, user_id, consent}.')
    mode = distill.add_mutually_exclusive_group()
    mode.add_argument('--dry-run', action='store_true', default=True, help='Emit counts only (default).')
    mode.add_argument('--apply', action='store_false', dest='dry_run', help='Persist accepted records and checkpoints.')
    distill.add_argument('--max-compressed-bytes', type=int, default=64 * 1024 * 1024)
    distill.add_argument('--max-decompressed-bytes', type=int, default=128 * 1024 * 1024)
    distill.add_argument('--max-events', type=int, default=100_000)
    distill.add_argument('--max-seconds', type=float, default=30)
    distill.add_argument('--quiet-seconds', type=float, default=60)
    rollback = commands.add_parser('rollback-distill', help='Withdraw imports recorded for one batch.')
    rollback.add_argument('--data-dir', type=Path, default=argparse.SUPPRESS)
    rollback.add_argument('batch_id')
    return parser


def main(argv=None):
    parser = _parser()
    args = parser.parse_args(argv)
    if args.command is None:
        service = build_service(args.data_dir)
        try:
            print(json.dumps(run_retention_prune(service, args.user_id)))
        finally:
            service.memory.close()
        return

    from pipelines.session_distill import Limits, SessionDistiller, load_grants

    root = args.data_dir if args.data_dir is not None else data_dir()
    state_path = root / 'session-distill.sqlite'
    if args.command == 'distill-sessions':
        try:
            grants = load_grants(args.ownership_file)
            limits = Limits(args.max_compressed_bytes, args.max_decompressed_bytes, args.max_events,
                            args.max_seconds, args.quiet_seconds)
            if args.dry_run:
                result = SessionDistiller(state_path).distill(args.sessions_root, grants, limits=limits)
                print(json.dumps(result))
                return
        except (ValueError, OSError, RecursionError):
            parser.error('Invalid ownership file, session root, or scan limits.')

    service = build_service(root)
    try:
        distiller = SessionDistiller(state_path, service.memory, service.retention.archive,
                                     synchronize=service.retention.sync_archive, on_change=service.increment_epoch)
        if args.command == 'rollback-distill':
            result = distiller.rollback(args.batch_id)
        elif service.runtime_switches()['use_memory']:
            result = distiller.distill(args.sessions_root, grants, limits=limits, dry_run=False)
        else:
            result = {'stored': 0, 'rejected': {'memory_disabled': 1}}
        print(json.dumps(result))
    except ValueError:
        parser.error('Invalid session root, ownership mapping, or batch identifier.')
    finally:
        service.memory.close()


if __name__ == '__main__':
    main()
