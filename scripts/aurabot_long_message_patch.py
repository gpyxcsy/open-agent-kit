#!/usr/bin/env python3
"""Offline, fail-closed fix for VM135's pre-items 2000-character reply gate.

Dry-run unless --apply. No SSH, sends, config edits, or service operations.
Keep the 2000-unit degeneration scan bound and every contamination detector;
only permit bounded long prose to reach oak-philosophy's items splitter.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import tempfile
from datetime import datetime, timezone

GUARD_SHA256 = '1677db530f87036af47a8b796cd782ff881d6f0efb86fa1fec77a0bf9d20180f'
OLD = "  if (raw.length > MAX_GUARD_CHARS) return { ok: false, text: '', reason: 'too-long' }"
NEW = "  // OAK long prose reaches the items splitter; retain all pollution/degeneration checks.\n  if (raw.length > 32000) return { ok: false, text: '', reason: 'too-long' }"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def transform(data):
    text = data.decode('utf-8')
    if text.count(OLD) != 1 or NEW in text:
        raise ValueError('unsupported guard anchor or patch already applied')
    return text.replace(OLD, NEW, 1).encode('utf-8')


def patch(root, apply=False, expected=GUARD_SHA256):
    path = root / 'src/chat/guard.js'
    if root.is_symlink() or any(parent.is_symlink() for parent in [path, path.parent, path.parent.parent]) or not path.is_file():
        raise ValueError('not a regular source path')
    before = path.read_bytes()
    if sha(before) != expected:
        raise ValueError('unsupported guard SHA256 (including already applied patch)')
    after = transform(before)
    report = {'path': str(path), 'beforeSha256': sha(before), 'afterSha256': sha(after), 'applied': apply}
    if not apply:
        return report
    st = path.stat()
    backup = path.with_name(path.name + '.oak-long-message.' + datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S.%fZ') + '.bak')
    with backup.open('xb') as handle:
        handle.write(before)
        handle.flush()
        os.fsync(handle.fileno())
    os.chmod(backup, st.st_mode & 0o777)
    if hasattr(os, 'chown'):
        os.chown(backup, st.st_uid, st.st_gid)
    if backup.read_bytes() != before:
        raise ValueError('backup mismatch')
    fd, temporary = tempfile.mkstemp(prefix='.oak-long-message.', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as handle:
            handle.write(after)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, st.st_mode & 0o777)
        if hasattr(os, 'chown'):
            os.chown(temporary, st.st_uid, st.st_gid)
        if path.read_bytes() != before:
            raise ValueError('source changed')
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    report['backup'] = str(backup)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--aurabot-root', required=True, type=Path)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    print(json.dumps(patch(args.aurabot_root, args.apply), indent=2))


if __name__ == '__main__':
    main()
