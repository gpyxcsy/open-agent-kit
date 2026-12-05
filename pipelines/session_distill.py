"""Read-only DSH V4 source scanning and explicitly authorized history imports."""
from collections import Counter
from contextlib import closing, contextmanager
from dataclasses import dataclass, replace
from hashlib import sha256
import json
import math
import os
from pathlib import Path, PurePosixPath
import re
import sqlite3
import stat
from time import monotonic, time
from uuid import uuid4

import zstandard

from mcp_hub.rag_mem_service import Principal
from mcp_hub.retention import MemoryItem
from mcp_hub.security import redact, safe_identifier, unsafe_reason

SCHEMA_VERSION = 1
_SOURCE_SCHEMA = 4
_NAMES = {'session.v4.jsonl', 'session.v4.jsonl.zstd'}
_CHUNK = 65536
_ZSTD_MAGIC = b'\x28\xb5\x2f\xfd'
_WRAPPED = re.compile(r'<compacted-summary>\s*(.*?)\s*</compacted-summary>', re.S)
_ENGINEERING = re.compile(
    r'修复|已验证|完成验证|回归测试|结论|根因|交接|已完成|变更摘要|排障优先|用户偏好|'
    r'\b(?:verified|fixed|resolved|root cause|regression tests? passed|'
    r'migration completed|handoff|implemented|changelog)\b', re.I)
_PREFERENCE = re.compile(r'(?:^|[。.!?\n])\s*(?:我偏好|我喜欢|我希望(?:以后|今后)|以后请|今后请|i prefer\b|my preference\b)', re.I)
_ATTACHMENT = re.compile(r'<(?:attachment|file)(?:\s[^>]*)?>.*?(?:</(?:attachment|file)>|$)', re.I | re.S)
_LEDGER = '''
CREATE TABLE IF NOT EXISTS ownership (session_id TEXT PRIMARY KEY, principal TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS checkpoints (
    principal TEXT NOT NULL, session_id TEXT NOT NULL, event_boundary INTEGER NOT NULL,
    schema_version INTEGER NOT NULL, content_hash TEXT NOT NULL, batch_id TEXT NOT NULL,
    memory_id TEXT NOT NULL UNIQUE, zone TEXT NOT NULL, status TEXT NOT NULL,
    PRIMARY KEY(principal, session_id, event_boundary, schema_version, content_hash));
CREATE INDEX IF NOT EXISTS checkpoints_batch ON checkpoints(batch_id);
CREATE TABLE IF NOT EXISTS retries (memory_id TEXT PRIMARY KEY, category TEXT NOT NULL, attempts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rollback_audit (batch_id TEXT NOT NULL, memory_id TEXT NOT NULL, principal TEXT NOT NULL,
    PRIMARY KEY(batch_id, memory_id));
'''


@dataclass(frozen=True, slots=True)
class Limits:
    max_compressed_bytes: int = 64 * 1024 * 1024
    max_decompressed_bytes: int = 128 * 1024 * 1024
    max_events: int = 100_000
    max_seconds: float = 30
    quiet_seconds: float = 60

    def __post_init__(self):
        integers = (self.max_compressed_bytes, self.max_decompressed_bytes, self.max_events)
        if any(type(value) is not int or value < 1 for value in integers):
            raise ValueError('invalid_scan_limits')
        if not (math.isfinite(self.max_seconds) and self.max_seconds > 0
                and math.isfinite(self.quiet_seconds) and self.quiet_seconds >= 0):
            raise ValueError('invalid_scan_limits')


@dataclass(frozen=True, slots=True)
class SessionGrant:
    """Bind an exact relative path and its expected V4 id to an authorized principal."""
    session_id: str
    principal: Principal
    consent: bool = False

    def __post_init__(self):
        safe_identifier(self.session_id)
        if not isinstance(self.principal, Principal) or type(self.consent) is not bool:
            raise ValueError('invalid_session_grant')


@dataclass(frozen=True, slots=True)
class _Candidate:
    boundary: int
    content: str
    basis: str
    zone: str = 'handoff'


class _ScanProblem(Exception):
    pass


class _Busy(Exception):
    pass


def _deadline(end):
    if monotonic() >= end:
        raise _ScanProblem('time_limit')


def _linked(path):
    return path.is_symlink() or path.is_junction()


def _paths(root):
    for directory, dirs, files in os.walk(root, followlinks=False):
        directory = Path(directory)
        dirs[:] = sorted(name for name in dirs if not _linked(directory / name))
        for name in sorted(_NAMES & set(files)):
            yield directory / name


def _is_safe_source(path, root):
    return not any(_linked(part) for part in (path, *path.parents) if part != root and part.is_relative_to(root))


def _frame_end(source, size, deadline):
    """Find one physically complete DSH Zstandard frame without decoding it yet."""
    def take(count):
        if source.tell() + count > size:
            raise _ScanProblem('damaged_tail')
        value = source.read(count)
        if len(value) != count:
            raise _ScanProblem('damaged_tail')
        return value

    if take(4) != _ZSTD_MAGIC:
        raise _ScanProblem('damaged_tail')
    descriptor = take(1)[0]
    if descriptor & 24:
        raise _ScanProblem('damaged_tail')
    single_segment = bool(descriptor & 32)
    size_flag = descriptor >> 6
    header_length = ((0 if single_segment else 1) + (0, 1, 2, 4)[descriptor & 3]
                     + ((1 << size_flag) if size_flag else int(single_segment)))
    take(header_length)
    while True:
        _deadline(deadline)
        block = int.from_bytes(take(3), 'little')
        kind = (block >> 1) & 3
        if kind == 3:
            raise _ScanProblem('damaged_tail')
        length = 1 if kind == 1 else block >> 3
        if source.tell() + length > size:
            raise _ScanProblem('damaged_tail')
        source.seek(length, os.SEEK_CUR)
        if block & 1:
            break
    if descriptor & 4:
        take(4)
    return source.tell()


class _FrameInput:
    def __init__(self, source, boundary):
        self.source, self.boundary = source, boundary

    def read(self, count):
        return self.source.read(min(count, self.boundary - self.source.tell()))


def _chunks(source, size, compressed, limits, deadline):
    total = 0
    if not compressed:
        while block := source.read(_CHUNK):
            _deadline(deadline)
            total += len(block)
            if total > limits.max_compressed_bytes:
                raise _ScanProblem('compressed_limit')
            if total > limits.max_decompressed_bytes:
                raise _ScanProblem('decompressed_limit')
            yield block
        return
    # Bound decoder state independently of the plaintext limit. Stage each complete
    # frame until its checksum is validated so torn or corrupt frames contribute no rows.
    decoder = zstandard.ZstdDecompressor(max_window_size=128 * 1024 * 1024)
    while source.tell() < size:
        _deadline(deadline)
        start = source.tell()
        boundary = _frame_end(source, size, deadline)
        source.seek(start)
        frame = bytearray()
        try:
            with decoder.stream_reader(_FrameInput(source, boundary), read_size=_CHUNK) as reader:
                while block := reader.read(min(_CHUNK, limits.max_decompressed_bytes - total + 1)):
                    _deadline(deadline)
                    total += len(block)
                    if total > limits.max_decompressed_bytes:
                        raise _ScanProblem('decompressed_limit')
                    frame.extend(block)
        except zstandard.ZstdError as exc:
            raise _ScanProblem('damaged_tail') from exc
        if source.tell() != boundary:
            raise _ScanProblem('damaged_tail')
        yield frame


def _lines(chunks):
    line = bytearray()
    for chunk in chunks:
        start = 0
        while (end := chunk.find(b'\n', start)) >= 0:
            if line:
                line.extend(chunk[start:end])
                yield line
                line = bytearray()
            else:
                yield chunk[start:end]
            start = end + 1
        line.extend(chunk[start:])
    if line:
        raise _ScanProblem('damaged_tail')


def _strict_json(line):
    def pairs(items):
        result = dict(items)
        if len(result) != len(items):
            raise ValueError('duplicate_json_member')
        return result

    def reject_constant(_):
        raise ValueError('non_finite_json')

    try:
        row = json.loads(line.decode('utf-8'), object_pairs_hook=pairs, parse_constant=reject_constant)
    except (ValueError, RecursionError) as exc:
        raise _ScanProblem('damaged_tail') from exc
    if not isinstance(row, dict):
        raise _ScanProblem('damaged_tail')
    return row


def _texts(blocks):
    if not isinstance(blocks, list):
        return ''
    return '\n'.join(block['text'] for block in blocks if isinstance(block, dict)
                     and block.get('type') == 'text' and isinstance(block.get('text'), str))


def _review(text, rejected):
    if not text:
        return ''
    clean = redact(text)
    reason = unsafe_reason(text) or unsafe_reason(clean)
    if reason:
        rejected[reason] += 1
        return ''
    # Unicode surrogates are representable as JSON escapes but invalid in the archive.
    try:
        clean.encode('utf-8')
    except UnicodeError:
        rejected['invalid_text'] += 1
        return ''
    return _ATTACHMENT.sub('', clean).strip()


def _curate(texts, matcher):
    selected = []
    for text in texts:
        in_fence = None
        for line in text.splitlines():
            line = line.strip()
            if line.startswith(('```', '~~~')):
                marker = line[:3]
                if in_fence is None or in_fence == marker:
                    in_fence = marker if in_fence is None else None
                continue
            if in_fence is None and 8 <= len(line) <= 1000 and matcher.search(line):
                selected.append(line)
                if len(selected) >= 6:
                    return '\n'.join(dict.fromkeys(selected))
    return '\n'.join(dict.fromkeys(selected))


class _Selection:
    def __init__(self, seeded, rejected):
        self.seeded, self.owned = seeded, not seeded
        self.rejected, self.candidates = rejected, []
        self.turn = None
        self.step = None
        self.user = ''
        self.user_blocked = False
        self.answers = []
        self.answer_blocked = False
        self.summary_seq = None
        self.summary_id = None

    def reset(self):
        self.turn, self.step, self.user, self.answers = None, None, '', []
        self.user_blocked = self.answer_blocked = False

    def add(self, boundary, content, basis, zone='handoff'):
        if content and len(content) <= 12000:
            self.candidates.append(_Candidate(boundary, content, basis, zone))
        elif content:
            self.rejected['oversize_candidate'] += 1

    def observe(self, row):
        kind, data, seq = row['type'], row['data'], row['seq']
        if not isinstance(data, dict):
            return
        if kind == 'session/end-seed' and data.get('inherited') is True:
            if not self.seeded:
                raise _ScanProblem('unsupported_header')
            self.owned = True
            self.candidates.clear()
            self.summary_seq, self.summary_id = None, None
            self.reset()
        if not self.owned:
            return
        if kind == 'compaction/summary':
            text = _texts(data.get('summary'))
            tagged = _WRAPPED.search(text)
            self.add(seq, _review(tagged[1] if tagged else text, self.rejected), 'compaction_summary')
            self.summary_seq, self.summary_id = seq, data.get('compactionId')
        elif kind == 'user/message' and data.get('role') == 'user':
            source = data.get('source')
            name = source.get('kind') if isinstance(source, dict) else None
            if name == 'user':
                text = _texts(data.get('content'))
                self.user = _review(text, self.rejected)
                self.user_blocked = bool(text.strip() and not self.user)
            elif name == 'compact-checkpoint' and self.summary_id is not None and source.get('compactionId') == self.summary_id:
                # DSH keeps the wrapping tags in the replacement user message.
                # The preceding summary event supplies the checkpoint boundary.
                if tagged := _WRAPPED.search(_texts(data.get('content'))):
                    if self.candidates and self.candidates[-1].boundary == self.summary_seq:
                        self.candidates.pop()
                    self.add(self.summary_seq, _review(tagged[1], self.rejected), 'compaction_summary')
                    self.summary_seq, self.summary_id = None, None
        elif kind == 'turn/start':
            number = data.get('turn')
            if self.turn is not None:
                self.rejected['incomplete_turn'] += 1
                self.reset()
            self.turn = number if type(number) is int and number > 0 else None
        elif kind == 'step/start' and self.turn is not None and data.get('turn') == self.turn:
            self.step = data.get('step')
        elif kind == 'step/end' and self.turn is not None and data.get('turn') == self.turn and data.get('step') == self.step:
            self.step = None
        elif kind == 'assistant/message' and self.turn is not None and data.get('turn') == self.turn:
            message = data.get('message')
            if (self.step is not None and data.get('step') == self.step and data.get('interrupted') is not True
                    and isinstance(message, dict) and message.get('role') == 'assistant'):
                text = _texts(message.get('content'))
                clean = _review(text, self.rejected)
                if text.strip() and not clean:
                    self.answer_blocked = True
                if clean:
                    self.answers.append(clean)
        elif kind == 'turn/end':
            reason = data.get('reason')
            normal = (self.turn is not None and self.turn == data.get('turn') and self.step is None
                      and isinstance(reason, dict) and reason.get('kind') == 'completed')
            if not normal:
                self.rejected['incomplete_turn'] += 1
            elif not (self.user_blocked or self.answer_blocked):
                preference = _curate([self.user], _PREFERENCE)
                conclusion = _curate(self.answers, _ENGINEERING)
                self.add(seq, preference, 'user_preference', 'personal')
                self.add(seq, conclusion, 'completed_turn')
                if not (preference or conclusion):
                    self.rejected['low_value_turn'] += 1
            self.reset()


def _scan(path, root, grant, limits, rejected):
    deadline = monotonic() + limits.max_seconds
    _deadline(deadline)
    if not _is_safe_source(path, root):
        raise _ScanProblem('symlink_source')
    initial = path.stat(follow_symlinks=False)
    if not stat.S_ISREG(initial.st_mode):
        raise _ScanProblem('invalid_source')
    if time() - initial.st_mtime < limits.quiet_seconds:
        raise _ScanProblem('active_session')
    if initial.st_size > limits.max_compressed_bytes:
        raise _ScanProblem('compressed_limit')

    def revision(info):
        # Python 3.12 Windows path and descriptor APIs may expose different ctime fields.
        change_time = () if os.name == 'nt' else (info.st_ctime_ns,)
        return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, *change_time)

    def open_source(name, flags):
        return os.open(name, flags | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0))

    selection = None
    seq = 0
    with open(path, 'rb', opener=open_source) as source:
        if revision(os.fstat(source.fileno())) != revision(initial):
            raise _ScanProblem('active_session')
        try:
            for line in _lines(_chunks(source, initial.st_size, path.suffix == '.zstd', limits, deadline)):
                _deadline(deadline)
                row = _strict_json(line)
                if selection is None:
                    if (row.get('type') != 'session' or row.get('version') != _SOURCE_SCHEMA
                            or type(row.get('isSeeded')) is not bool
                            or any(type(row.get(key)) is not int or row[key] < 0 for key in ('createdAt', 'delegationDepth'))):
                        raise _ScanProblem('unsupported_header')
                    if row.get('id') != grant.session_id:
                        raise _ScanProblem('session_identity_mismatch')
                    selection = _Selection(row['isSeeded'], rejected)
                    continue
                if seq >= limits.max_events:
                    raise _ScanProblem('event_limit')
                if (type(row.get('seq')) is not int or row['seq'] != seq or type(row.get('time')) is not int
                        or not isinstance(row.get('type'), str) or 'data' not in row):
                    raise _ScanProblem('damaged_tail')
                selection.observe(row)
                seq += 1
        except _ScanProblem as problem:
            if str(problem) != 'damaged_tail' or selection is None:
                raise
            rejected['damaged_tail'] += 1
        _deadline(deadline)
        if (revision(os.fstat(source.fileno())) != revision(initial) or not _is_safe_source(path, root)
                or revision(path.stat(follow_symlinks=False)) != revision(initial)):
            raise _ScanProblem('active_session')
    if selection is None or not selection.owned:
        raise _ScanProblem('unsupported_header')
    if selection.turn is not None:
        rejected['incomplete_turn'] += 1
    return selection.candidates, seq


class SessionDistiller:
    def __init__(self, state_path, memory=None, archive=None, *, synchronize=None, on_change=None):
        self.state_path = Path(state_path)
        self.lock_path = self.state_path.with_name(self.state_path.name + '.lock')
        self.memory, self.archive = memory, archive
        self.synchronize, self.on_change = synchronize, on_change

    @contextmanager
    def _writer(self):
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.lock_path, timeout=0)) as lock:
            try:
                lock.execute('BEGIN IMMEDIATE')
            except sqlite3.OperationalError as exc:
                if exc.sqlite_errorcode in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                    raise _Busy from exc
                raise
            with closing(sqlite3.connect(self.state_path)) as db:
                db.executescript(_LEDGER)
                yield db

    @contextmanager
    def _reader(self):
        if not self.state_path.is_file():
            yield None
            return
        with closing(sqlite3.connect(self.state_path.resolve().as_uri() + '?mode=ro', uri=True)) as db:
            ready = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ownership'").fetchone()
            yield db if ready else None

    def distill(self, root, grants, *, limits=Limits(), dry_run=True):
        root = Path(root).absolute()
        if not root.is_dir() or any(_linked(path) for path in (root, *root.parents)):
            raise ValueError('invalid_source_root')
        for relative, grant in grants.items():
            path = PurePosixPath(relative)
            if (str(path) != relative or path.is_absolute() or '..' in path.parts or ':' in relative
                    or '\\' in relative or path.name not in _NAMES or not isinstance(grant, SessionGrant)):
                raise ValueError('invalid_session_grant')
        batch_id = None if dry_run else uuid4().hex
        counts = dict(dry_run=dry_run, batch_id=batch_id, schema_version=SCHEMA_VERSION,
                      source_schema_version=_SOURCE_SCHEMA, candidates=0, stored=0,
                      checkpoint_hits=0, existing=0, sources=[])
        rejected, basis = Counter(), Counter()
        try:
            with (self._reader() if dry_run else self._writer()) as db:
                self._distill(db, root, grants, limits, counts, rejected, basis)
        except _Busy:
            rejected['distill_busy'] += 1
        return {**counts, 'rejected': dict(rejected), 'basis': dict(basis)}

    def _distill(self, db, root, grants, limits, counts, rejected, basis):
        batch_id = counts['batch_id']
        owners = {}
        conflicts = set()
        for grant in grants.values():
            if not grant.consent:
                continue
            previous = owners.setdefault(grant.session_id, grant.principal.user_id)
            if previous != grant.principal.user_id:
                conflicts.add(grant.session_id)
        for path in _paths(root):
            relative = path.relative_to(root).as_posix()
            grant = grants.get(relative)
            if not _is_safe_source(path, root):
                rejected['symlink_source'] += 1
                continue
            if grant is None or not grant.consent:
                rejected['unauthorized_source' if grant is None else 'no_consent'] += 1
                continue
            owner = grant.principal.user_id
            stored_owner = db.execute('SELECT principal FROM ownership WHERE session_id=?',
                                      (grant.session_id,)).fetchone() if db else None
            if grant.session_id in conflicts or (stored_owner and stored_owner[0] != owner):
                rejected['session_owner_conflict'] += 1
                continue
            try:
                candidates, events = _scan(path, root, grant, limits, rejected)
            except _ScanProblem as problem:
                rejected[str(problem)] += 1
                continue
            except OSError:
                rejected['source_io_error'] += 1
                continue
            if batch_id:
                with db:
                    db.execute('INSERT OR IGNORE INTO ownership VALUES (?, ?)', (grant.session_id, owner))
            counts['sources'].append({'source_hash': sha256(relative.encode('utf-8')).hexdigest()[:16],
                                      'events': events, 'candidates': len(candidates)})
            counts['candidates'] += len(candidates)
            for candidate in candidates:
                basis[candidate.basis] += 1
                if batch_id:
                    self._persist(db, batch_id, owner, grant.session_id, candidate, counts, rejected)

    def _persist(self, db, batch, owner, session_id, candidate, counts, rejected):
        # Install a durable intent before touching either repository. A retry can
        # reuse this ID after a process dies anywhere between the external writes.
        item = MemoryItem.create(owner, candidate.zone, candidate.content, utility_score=.85, resolved=True)
        key = (owner, session_id, candidate.boundary, SCHEMA_VERSION, item.content_hash)
        row = db.execute('''SELECT memory_id, status FROM checkpoints WHERE principal=? AND session_id=?
                            AND event_boundary=? AND schema_version=? AND content_hash=?''', key).fetchone()
        if row is not None:
            memory_id, status = row
            if status == 'committed':
                counts['checkpoint_hits'] += 1
                return
            if status == 'rolling_back':
                rejected['rollback_pending'] += 1
                return
            item = replace(item, memory_id=memory_id)
        else:
            with db:
                db.execute('INSERT INTO checkpoints VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                           (*key, batch, item.memory_id, item.zone, 'pending'))
        try:
            stored = self.memory.upsert(item, reconcile=False)
            if stored.memory_id != item.memory_id:
                if stored.user_id != owner or stored.zone != item.zone or stored.content_hash != item.content_hash:
                    raise ValueError('unconfirmed_memory_upsert')
                with db:
                    db.execute('DELETE FROM retries WHERE memory_id=?', (item.memory_id,))
                    db.execute('DELETE FROM checkpoints WHERE memory_id=?', (item.memory_id,))
                counts['existing'] += 1
                return
            if stored.user_id != owner or stored.zone != item.zone or stored.content_hash != item.content_hash:
                raise ValueError('unconfirmed_memory_upsert')
            self.archive.save(stored, self.synchronize)
            if self.on_change:
                self.on_change()
        except Exception:
            self._retry(db, item.memory_id, 'persistence_failed')
            rejected['persistence_failed'] += 1
            return
        with db:
            db.execute("UPDATE checkpoints SET status='committed' WHERE memory_id=?", (item.memory_id,))
            db.execute('DELETE FROM retries WHERE memory_id=?', (item.memory_id,))
        counts['stored'] += 1

    @staticmethod
    def _retry(db, memory_id, category):
        with db:
            db.execute('''INSERT INTO retries VALUES (?, ?, 1) ON CONFLICT(memory_id)
                          DO UPDATE SET category=excluded.category, attempts=attempts+1''', (memory_id, category))

    def rollback(self, batch_id):
        safe_identifier(batch_id)
        removed = 0
        rejected = Counter()
        try:
            with self._writer() as db:
                with db:
                    db.execute("UPDATE checkpoints SET status='rolling_back' WHERE batch_id=?", (batch_id,))
                rows = db.execute('SELECT principal, zone, memory_id FROM checkpoints WHERE batch_id=?', (batch_id,)).fetchall()
                for owner, zone, memory_id in rows:
                    try:
                        if delete_import := getattr(self.memory, 'delete_import_id', None):
                            delete_import(owner, zone, memory_id)
                        else:
                            self.memory.delete_ids(owner, [memory_id])
                        self.archive.delete(owner, zone, memory_id)
                        if self.on_change:
                            self.on_change()
                    except Exception:
                        self._retry(db, memory_id, 'rollback_failed')
                        rejected['rollback_failed'] += 1
                        continue
                    with db:
                        db.execute('INSERT OR IGNORE INTO rollback_audit VALUES (?, ?, ?)', (batch_id, memory_id, owner))
                        db.execute('DELETE FROM retries WHERE memory_id=?', (memory_id,))
                        db.execute('DELETE FROM checkpoints WHERE memory_id=?', (memory_id,))
                    removed += 1
        except _Busy:
            rejected['distill_busy'] += 1
        return {'batch_id': batch_id, 'removed': removed, 'rejected': dict(rejected)}


def load_grants(path):
    """Load an operator-owned JSON mapping of exact source paths to consent records."""
    data = json.loads(Path(path).read_text(encoding='utf-8'))
    if not isinstance(data, dict):
        raise ValueError('invalid_session_grant')
    grants = {}
    for relative, entry in data.items():
        if not isinstance(entry, dict) or entry.keys() != {'session_id', 'user_id', 'consent'}:
            raise ValueError('invalid_session_grant')
        user = safe_identifier(entry['user_id'])
        grants[relative] = SessionGrant(entry['session_id'], Principal(user, user), entry['consent'])
    return grants
