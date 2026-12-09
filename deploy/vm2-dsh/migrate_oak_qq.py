#!/usr/bin/env python3
"""Offline, restartable OAK QQ migration. Default --check never writes.

Run --prepare only after stopping oak-dsh and oak-qq. Install/start the independent
service and exercise it, then stop oak-dsh and use --activate. --activate verifies
the service's manifest (including independent history) before retiring legacy
files. Services are never started/stopped here. Keep the private backup for
--rollback; rollback restores legacy files and preserves independent service data.

Python 3.10+, Linux, stdlib only. Run this deployed in /opt/open-agent-kit.
"""
from __future__ import annotations

import argparse
import copy
from contextlib import closing
import datetime as dt
import fcntl
import grp
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import socket
import sqlite3
import stat
import subprocess
import sys
import uuid

BASE = Path('/var/lib/open-agent-kit')
PLUGIN = BASE / 'dsh/plugins-data/aurabot'
DATA = BASE / 'oak-qq'
BACKUPS = BASE / 'oak-qq-migration-backup'
ENV = Path('/etc/open-agent-kit/oak-qq.env')
SOCKET = Path('/run/oak-qq/bridge.sock')
REPO = Path('/opt/open-agent-kit/deploy/vm2-dsh')
MARKER = DATA / '.migration.json'
CONFIG = PLUGIN / 'config.json'
PERSONA = PLUGIN / 'personas/phil-maid.md'
LEGACY = [Path('modules/oak-philosophy'), Path('modules/history-vault'),
          Path('modules-data/oak-philosophy'), Path('modules-data/history-vault')]
MAX_FILE = 8 * 1024 * 1024


class MigrationError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise MigrationError(message)


def safe(path: Path, kind=None, exists=True):
    """Reject symlinks in every component, and special files at the leaf."""
    require(path.is_absolute(), 'Absolute paths are required')
    for part in [*reversed(path.parents), path]:
        try:
            st = part.lstat()
        except FileNotFoundError:
            if part == path and not exists:
                return False
            raise MigrationError('Required path is missing: ' + str(part)) from None
        require(not stat.S_ISLNK(st.st_mode), 'Symlink refused: ' + str(part))
    mode = path.lstat().st_mode
    if kind == 'file':
        require(stat.S_ISREG(mode), 'Expected regular file: ' + str(path))
    elif kind == 'dir':
        require(stat.S_ISDIR(mode), 'Expected directory: ' + str(path))
    elif kind == 'socket':
        require(stat.S_ISSOCK(mode), 'Expected socket: ' + str(path))
    else:
        require(stat.S_ISREG(mode) or stat.S_ISDIR(mode), 'Special file refused: ' + str(path))
    return True


def tree_safe(path):
    safe(path, 'dir')
    for root, dirs, files in os.walk(path, followlinks=False):
        for name in dirs + files:
            safe(Path(root) / name)


def text(path):
    safe(path, 'file')
    require(path.stat().st_size <= MAX_FILE, 'Input exceeds size limit: ' + str(path))
    return path.read_text(encoding='utf-8-sig')


def load(path):
    value = json.loads(text(path))
    require(isinstance(value, dict), 'Expected JSON object: ' + str(path))
    return value


def digest(path):
    safe(path, 'file')
    h = hashlib.sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def atomic(path, content, mode=0o600, uid=0, gid=0):
    safe(path.parent, 'dir')
    safe(path, 'file', exists=False)
    temp = path.with_name('.' + path.name + '.' + uuid.uuid4().hex)
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8', newline='\n') as stream:
            stream.write(content)
            stream.flush()
            os.fchmod(stream.fileno(), mode)
            os.fchown(stream.fileno(), uid, gid)
            os.fsync(stream.fileno())
        os.replace(temp, path)
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if temp.exists():
            temp.unlink()


def save(path, value):
    atomic(path, json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def mkdir(path):
    safe(path.parent, 'dir')
    path.mkdir(mode=0o700)
    os.chmod(path, 0o700)


def inactive(unit):
    result = subprocess.run(['systemctl', 'show', unit, '--property=ActiveState', '--value'],
                            capture_output=True, text=True, timeout=15, check=True)
    require(result.stdout.strip() in ('inactive', 'failed'), unit + ' must be stopped first')


def quiet_services():
    inactive('oak-dsh.service')
    inactive('oak-qq.service')


def env_values(path):
    """Parse literal systemd/dotenv assignments, never source or expand them."""
    if not path.exists():
        safe(path, exists=False)
        return {}
    values = {}
    for line in text(path).splitlines():
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        match = re.fullmatch(r'(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)', line)
        require(match is not None, 'Unsupported environment-file syntax')
        value = match[2]
        if value.startswith('"'):
            try:
                value = json.loads(value)
            except ValueError:
                raise MigrationError('Unsupported quoted environment value') from None
        elif value.startswith("'"):
            require(value.endswith("'") and len(value) >= 2, 'Invalid environment quoting')
            value = value[1:-1]
        require('\n' not in value and '\r' not in value and '\x00' not in value,
                'Invalid environment value')
        values[match[1]] = value
    return values


def inputs():
    cfg = load(CONFIG)
    owner = str(cfg.get('ownerQQ', ''))
    require(re.fullmatch(r'\d{1,128}', owner), 'ownerQQ must be a QQ identifier')
    ext = cfg.get('ext', {})
    require(isinstance(ext, dict), 'Invalid legacy ext config')
    settings = copy.deepcopy(ext.get('oak-philosophy', {}))
    history = copy.deepcopy(ext.get('history-vault', {}))
    require(isinstance(settings, dict) and isinstance(history, dict), 'Invalid module settings')
    persona = text(PERSONA)
    header = re.match(r'\A---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)', persona)
    require(header is not None, 'Persona must have a frontmatter header')
    require(re.search(r'^name:\s*\S', header[0], re.M), 'Persona name is missing')
    body = persona[header.end():].strip()
    require(bool(body), 'Persona body is empty')
    namespace = cfg.get('persona', {})
    require(isinstance(namespace, dict) and namespace.get('current') == 'phil-maid',
            'Expected active persona phil-maid; inspect configuration manually')
    require(bool(namespace.get('dataOwner')), 'Stable persona.dataOwner is required')
    private = env_values(Path('/etc/open-agent-kit/open-agent-kit.env'))
    mcp_url = settings.pop('mcpUrl', '') or private.get('OAK_PHILOSOPHY_MCP_URL', '')
    mcp_token = settings.pop('mcpToken', '') or private.get('OAK_PHILOSOPHY_MCP_TOKEN', '')
    require(isinstance(mcp_url, str) and isinstance(mcp_token, str) and bool(mcp_token),
            'OAK MCP endpoint/token must be configured')
    environment = {'OAK_QQ_DATA_DIR': str(DATA), 'OAK_QQ_SOCKET': str(SOCKET),
                   'OAK_PHILOSOPHY_MCP_URL': mcp_url or 'http://127.0.0.1:8073/mcp',
                   'OAK_PHILOSOPHY_MCP_TOKEN': mcp_token}
    for value in environment.values():
        require(not any(c in value for c in '\n\r\x00'), 'Invalid environment value')
    return cfg, {'owner': owner, 'settings': settings, 'history': history}, body, header[0], environment


def snapshot_sqlite(source, destination):
    safe(source, 'file')
    safe(destination, 'file', exists=False)
    require(not destination.exists(), 'SQLite destination exists')
    temp = destination.with_name('.' + destination.name + '.snapshot')
    if temp.exists() or temp.is_symlink():
        safe(temp, 'file')
        temp.unlink()  # Only a known, private incomplete snapshot is discarded.
    # mode=ro avoids opening the source for writes; SQLite backup includes committed WAL.
    with closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True, timeout=10)) as old:
        with closing(sqlite3.connect(temp, timeout=10)) as new:
            old.backup(new, pages=256, sleep=0.05)
            require(new.execute('PRAGMA quick_check').fetchall() == [('ok',)],
                    'SQLite backup integrity check failed')
    os.chmod(temp, 0o600)
    os.replace(temp, destination)


def copy_legacy(source, destination):
    tree_safe(source)
    safe(destination.parent, 'dir')
    require(not destination.exists() and not destination.is_symlink(), 'Backup destination conflicts')
    staging = destination.with_name('.' + destination.name + '.partial')
    if staging.exists() or staging.is_symlink():
        tree_safe(staging)
        shutil.rmtree(staging)  # A known incomplete generated copy, never a source.
    shutil.copytree(source, staging, symlinks=False)
    # Replace database copies with coherent SQLite snapshots, retaining other files
    # (WAL sidecars are omitted because the standalone snapshot already includes them).
    for db in source.rglob('*.sqlite'):
        target = staging / db.relative_to(source)
        target.unlink()
        for suffix in ('-wal', '-shm', '-journal'):
            sidecar = Path(str(target) + suffix)
            if sidecar.exists():
                sidecar.unlink()
        snapshot_sqlite(db, target)
    staging.rename(destination)


def journal():
    marker = load(MARKER)
    backup = Path(marker.get('backup', ''))
    require(backup.parent == BACKUPS and backup.name == marker.get('id'), 'Invalid migration marker')
    safe(backup, 'dir')
    require(backup.stat().st_uid == 0 and stat.S_IMODE(backup.stat().st_mode) == 0o700,
            'Backup must be root owned mode 0700')
    state = load(backup / 'journal.json')
    require(state.get('id') == marker['id'], 'Migration identity mismatch')
    return backup, state


def report():
    if DATA.exists() or DATA.is_symlink():
        backup, state = journal()
        for name in ('config.json', 'persona.md', 'state.json', 'extract_queue.sqlite'):
            if state['phase'] != 'preparing':
                safe(DATA / name, 'file')
        print('Existing migration phase: ' + state['phase'])
        print('Private backup: ' + str(backup))
        print('No credentials are displayed. --check performs no writes or service operations.')
        return
    inputs()
    for relative in LEGACY:
        source = PLUGIN / relative
        if source.exists() or source.is_symlink():
            tree_safe(source)
    for relative in ('modules-data/oak-philosophy/extract_queue.sqlite',
                     'modules-data/oak-philosophy/state.json',
                     'modules-data/history-vault/vault.sqlite'):
        safe(PLUGIN / relative, 'file')
    for name in ('index.mjs', 'rpc.mjs'):
        safe(REPO / 'aurabot-modules/oak-philosophy' / name, 'file')
    safe(REPO / 'oak-qq/service.mjs', 'file')
    if DATA.exists() or DATA.is_symlink():
        backup, state = journal()
        print('Existing migration phase: ' + state['phase'])
        print('Private backup: ' + str(backup))
    else:
        safe(DATA, exists=False)
        require(not ENV.exists() and not ENV.is_symlink(), 'Existing oak-qq.env conflicts with preparation')
        print('Sources and adapter inspected; --prepare requires stopped oak-dsh and oak-qq.')
    print('No credentials are displayed. --check performs no writes or service operations.')


def prepare():
    quiet_services()
    if DATA.exists() or DATA.is_symlink():
        backup, state = journal()
        require(state['phase'] in ('preparing', 'prepared'), 'Migration is already activated or rolled back')
        if state['phase'] == 'prepared':
            print('Already prepared; independent data left unchanged.')
            return
    else:
        report()
        require(not ENV.exists() and not ENV.is_symlink(), 'Existing oak-qq.env conflicts')
        if not BACKUPS.exists():
            mkdir(BACKUPS)
        safe(BACKUPS, 'dir')
        require(BACKUPS.stat().st_uid == 0 and stat.S_IMODE(BACKUPS.stat().st_mode) == 0o700,
                'Backup root must be root owned mode 0700')
        identity = dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ-') + uuid.uuid4().hex[:12]
        backup = BACKUPS / identity
        mkdir(backup)
        state = {'id': identity, 'phase': 'preparing', 'legacy': [], 'retired': [],
                 'config_sha256': digest(CONFIG), 'persona_sha256': digest(PERSONA)}
        save(backup / 'journal.json', state)
        mkdir(DATA)
        save(MARKER, {'id': identity, 'backup': str(backup)})
    # Restart after a partial snapshot by filling only absent snapshot destinations.
    for relative in LEGACY:
        source = PLUGIN / relative
        destination = backup / relative.as_posix().replace('/', '__')
        if source.exists():
            if relative.as_posix() not in state['legacy']:
                if destination.exists():
                    tree_safe(destination)  # Atomic completed copy, interrupted before journal update.
                else:
                    copy_legacy(source, destination)
                state['legacy'].append(relative.as_posix())
                save(backup / 'journal.json', state)
    for source, name in ((CONFIG, 'config.json'), (PERSONA, 'phil-maid.md')):
        target = backup / name
        if not target.exists():
            atomic(target, text(source))
    cfg, service_cfg, body, _, environment = inputs()
    require(digest(CONFIG) == state['config_sha256'] and digest(PERSONA) == state['persona_sha256'],
            'Legacy config/persona changed during preparation')
    owner = pwd.getpwnam('oak-qq').pw_uid
    group = grp.getgrnam('open-agent-kit').gr_gid
    generated = {'config.json': json.dumps(service_cfg, ensure_ascii=False, indent=2) + '\n',
                 'persona.md': body + '\n',
                 'state.json': text(PLUGIN / 'modules-data/oak-philosophy/state.json')}
    for name, content in generated.items():
        target = DATA / name
        if target.exists():
            require(text(target) == content, 'Existing service file conflicts: ' + name)
        else:
            atomic(target, content, uid=owner, gid=group)
    history = DATA / 'history'
    if not history.exists():
        mkdir(history)
    safe(history, 'dir')
    for source, target in ((PLUGIN / 'modules-data/oak-philosophy/extract_queue.sqlite', DATA / 'extract_queue.sqlite'),
                           (PLUGIN / 'modules-data/history-vault/vault.sqlite', history / 'vault.sqlite')):
        if not target.exists():
            snapshot_sqlite(source, target)
        else:
            safe(target, 'file')
        os.chown(target, owner, group)
        os.chmod(target, 0o600)
    env_text = ''.join(key + '=' + json.dumps(value, ensure_ascii=False) + '\n'
                       for key, value in environment.items())
    if ENV.exists():
        require(text(ENV) == env_text, 'Existing oak-qq.env conflicts')
    else:
        atomic(ENV, env_text)
    for directory in (history, DATA):
        os.chown(directory, owner, group)
        os.chmod(directory, 0o700)
    # The root-owned journal lives outside the service-writable directory.
    state['phase'] = 'prepared'
    save(backup / 'journal.json', state)
    print('Prepared independent data and root-private environment. Legacy files retained.')
    print('Private backup: ' + str(backup))
    print('Start and smoke-test oak-qq separately, then use --activate while oak-dsh is stopped.')


def manifest():
    result = subprocess.run(['systemctl', 'is-active', '--quiet', 'oak-qq.service'], timeout=15)
    require(result.returncode == 0, 'oak-qq service must be active')
    safe(SOCKET, 'socket')
    metadata = SOCKET.stat()
    require(metadata.st_uid == pwd.getpwnam('oak-qq').pw_uid and
            metadata.st_gid == grp.getgrnam('open-agent-kit').gr_gid and
            stat.S_IMODE(metadata.st_mode) == 0o660,
            'Socket must be oak-qq:open-agent-kit mode 0660')
    with socket.socket(socket.AF_UNIX) as peer:
        peer.settimeout(5)
        peer.connect(str(SOCKET))
        owner = load(DATA / 'config.json')['owner']
        peer.sendall((json.dumps({'id': 1, 'method': 'manifest', 'data': {'owner': owner}}) + '\n').encode())
        frame = b''
        while b'\n' not in frame:
            chunk = peer.recv(65536)
            require(bool(chunk), 'Service disconnected during health check')
            frame += chunk
            require(len(frame) <= 1024 * 1024, 'Service health frame too large')
    response = json.loads(frame.split(b'\n', 1)[0])
    require(response.get('id') == 1 and not response.get('error'), 'Service manifest request failed')
    spec = response.get('result', {})
    require(isinstance(spec, dict) and isinstance(spec.get('persona'), str) and spec['persona'].strip(),
            'Service persona manifest is invalid')
    require(any(isinstance(tool, dict) and tool.get('name') == 'recall_history'
                for tool in spec.get('tools', [])), 'Independent recall_history support is required')


def activate():
    inactive('oak-dsh.service')
    backup, state = journal()
    require(state['phase'] in ('prepared', 'activating', 'active'), 'Run --prepare first')
    manifest()
    if state['phase'] == 'active':
        print('Already activated; no legacy files modified.')
        return
    if state['phase'] == 'prepared':
        require(digest(CONFIG) == state['config_sha256'] and digest(PERSONA) == state['persona_sha256'],
                'Legacy config/persona changed since preparation; inspect before cutover')
        state['phase'] = 'activating'
        save(backup / 'journal.json', state)
    cfg = load(backup / 'config.json')
    header = re.match(r'\A---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)', text(backup / 'phil-maid.md'))[0]
    uid = CONFIG.stat().st_uid
    gid = CONFIG.stat().st_gid
    # Move original source trees out of the plugin only after independent health.
    # Record intent before rename so a killed process can safely resume.
    for relative_text in state['legacy']:
        relative = Path(relative_text)
        source = PLUGIN / relative
        archived = backup / ('retired__' + relative_text.replace('/', '__'))
        if relative_text not in state['retired']:
            state['retired'].append(relative_text)
            save(backup / 'journal.json', state)
        if not archived.exists():
            require(source.exists(), 'Legacy retirement source missing')
            tree_safe(source)
            require(source.stat().st_dev == backup.stat().st_dev, 'Retirement requires same filesystem')
            source.rename(archived)
    adapter = PLUGIN / 'modules/oak-philosophy'
    if not adapter.exists():
        adapter.mkdir(mode=0o750)
        os.chown(adapter, uid, gid)
    safe(adapter, 'dir')
    require(set(p.name for p in adapter.iterdir()) <= {'index.mjs', 'rpc.mjs'}, 'Unexpected adapter contents')
    for name in ('index.mjs', 'rpc.mjs'):
        source = REPO / 'aurabot-modules/oak-philosophy' / name
        atomic(adapter / name, text(source), mode=0o640, uid=uid, gid=gid)
    cfg.setdefault('modules', {})['memory'] = {'enabled': False, 'useBuiltin': False}
    cfg['modules']['history-vault'] = {'enabled': False, 'useBuiltin': False}
    cfg.setdefault('ext', {}).pop('oak-philosophy', None)
    cfg['ext'].pop('history-vault', None)
    cfg['memory'] = {**cfg.get('memory', {}), 'enabled': False}
    atomic(CONFIG, json.dumps(cfg, ensure_ascii=False, indent=2) + '\n', uid=uid, gid=gid)
    atomic(PERSONA, header + '\nOAK provides persona.\n', mode=0o640, uid=uid, gid=gid)
    state['phase'] = 'active'
    save(backup / 'journal.json', state)
    print('Activated adapter and persona stub; namespaces preserved and legacy files archived.')
    print('Start oak-dsh separately and verify QQ owner commands, extraction and recall_history.')


def rollback():
    quiet_services()
    backup, state = journal()
    require(state['phase'] in ('prepared', 'activating', 'active', 'rolling-back', 'rolled-back'),
            'Preparation incomplete; inspect private backup manually')
    if state['phase'] == 'rolled-back':
        print('Already rolled back; independent data preserved.')
        return
    state['phase'] = 'rolling-back'
    save(backup / 'journal.json', state)
    # Preserve any changed adapter/source files in the backup rather than deleting them.
    for relative_text in state['legacy']:
        relative = Path(relative_text)
        source = PLUGIN / relative
        original = backup / relative_text.replace('/', '__')
        preserved = backup / ('rollback-current__' + relative_text.replace('/', '__'))
        if source.exists() and not preserved.exists():
            tree_safe(source)
            source.rename(preserved)
        if not source.exists():
            copy_legacy(original, source)
            uid = CONFIG.stat().st_uid
            gid = CONFIG.stat().st_gid
            for root, dirs, files in os.walk(source):
                os.chown(root, uid, gid)
                for name in dirs + files:
                    os.chown(Path(root) / name, uid, gid)
    uid, gid = CONFIG.stat().st_uid, CONFIG.stat().st_gid
    atomic(CONFIG, text(backup / 'config.json'), uid=uid, gid=gid)
    atomic(PERSONA, text(backup / 'phil-maid.md'), mode=0o640, uid=uid, gid=gid)
    state['phase'] = 'rolled-back'
    save(backup / 'journal.json', state)
    print('Legacy config/modules/data/persona restored. Independent data and private environment retained.')
    print('Keep oak-qq stopped before restarting oak-dsh. Backups retain credentials; protect mode 0700.')


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--check', action='store_true', help='Read-only validation (default)')
    modes.add_argument('--prepare', action='store_true', help='Snapshot/copy data; both services must be stopped')
    modes.add_argument('--activate', action='store_true', help='Retire legacy files after independent service health')
    modes.add_argument('--rollback', action='store_true', help='Restore legacy files; both services must be stopped')
    args = parser.parse_args()
    if not (args.prepare or args.activate or args.rollback):
        report()
        return
    require(os.geteuid() == 0, 'Mutation phases require root')
    # Lock an existing directory: --check creates neither lock nor journal files.
    safe(BASE, 'dir')
    lock = os.open(BASE, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise MigrationError('Another migration process is running') from None
        if args.prepare:
            prepare()
        elif args.activate:
            activate()
        else:
            rollback()
    finally:
        os.close(lock)


if __name__ == '__main__':
    try:
        main()
    except (MigrationError, OSError, ValueError, KeyError, sqlite3.Error, subprocess.SubprocessError):
        # Exception text may contain tokens, JSON fragments, or SQLite rows.
        print('Migration stopped safely. No service was started/stopped. Inspect paths, service state and private backup; --check is read-only.', file=sys.stderr)
        sys.exit(1)
