"""Non-destructive retention repair. Defaults to dry-run; --apply makes a SQLite backup first."""
import argparse
from pathlib import Path
import sqlite3
from datetime import datetime, UTC

from mcp_hub.mem0_adapter import SQLiteMemoryAdapter


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('database', type=Path)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    path = args.database.resolve(strict=True)
    if args.apply:
        backup = path.with_name(path.name + '.before-retention-cap-' + datetime.now(UTC).strftime('%Y%m%dT%H%M%S%fZ'))
        with sqlite3.connect(path) as source, sqlite3.connect(backup) as dest:
            source.backup(dest)
        backup.chmod(0o600)
        print('backup', backup)
    adapter = SQLiteMemoryAdapter(path)
    try:
        result = adapter.clamp_retention_metadata(dry_run=not args.apply)
        print({'dry_run': result['dry_run'], 'changed': result['changed']})
    finally:
        adapter.close()


if __name__ == '__main__':
    main()
