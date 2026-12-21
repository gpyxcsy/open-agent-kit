"""Retention policy and portable, verified Markdown snapshots."""
from contextlib import closing, contextmanager
from dataclasses import dataclass, replace
from datetime import UTC, datetime
import hashlib
import json
import math
from pathlib import Path
import sqlite3
from threading import RLock
from uuid import uuid4

from .security import canonical, safe_identifier, unsafe_reason

SOURCE_WEIGHTS = {'verified_case': 1.0, 'user_explicit': .8, 'auto_distilled': .3, 'chitchat': .02}
DEFAULT_PRUNE_MIN_SCORE = .12
DEFAULT_COOLDOWN_HOURS = 12.0
DEFAULT_BOOST = 1.6
DEEP_BOOST = 2.0
MAX_STABILITY_DAYS = 365.0
MAX_PINNED_STABILITY_DAYS = 365.0
MAX_IDLE_DAYS = 365.0


def idle_expired(item, now):
    """Pins and verified cases remain protected; ordinary idle memories leave recall."""
    return (not item.is_pinned and item.source_type != 'verified_case'
            and (now - item.last_accessed_at).total_seconds() >= MAX_IDLE_DAYS * 86400)


def bounded_retention(item):
    """Normalize legacy metadata without changing content, identity or pin protection.

    retention_score is an unnormalized ranking strength, not a probability.
    Pins are protected by policy, not by an effectively infinite half-life.
    """
    cap = MAX_PINNED_STABILITY_DAYS if item.is_pinned else MAX_STABILITY_DAYS
    stability = item.stability_days
    if not isinstance(stability, (int, float)) or not math.isfinite(stability) or stability <= 0:
        stability = cap if stability == float('inf') else 30.0
    utility = item.utility_score
    if not isinstance(utility, (int, float)) or not math.isfinite(utility):
        utility = 0.0
    return replace(item, stability_days=min(cap, float(stability)),
                   utility_score=min(1.0, max(0.0, float(utility))))


@dataclass(frozen=True, slots=True)
class MemoryItem:
    memory_id: str
    user_id: str
    zone: str
    content: str
    created_at: datetime
    last_accessed_at: datetime
    access_count: int
    is_pinned: bool
    source_type: str
    utility_score: float
    content_hash: str
    resolved: bool = False
    stability_days: float = 30.0
    last_reinforced_at: datetime | None = None

    @classmethod
    def create(cls, user_id, zone, content, *, now=None, is_pinned=False,
               source_type='auto_distilled', utility_score=0.0, resolved=False, stability_days=30.0):
        safe_identifier(user_id)
        safe_identifier(zone)
        if not isinstance(content, str) or not content.strip() or len(content) > 32000:
            raise ValueError('invalid_memory_content')
        if (source_type not in SOURCE_WEIGHTS or not 0 <= utility_score <= 1
                or not math.isfinite(stability_days) or stability_days <= 0):
            raise ValueError('invalid_retention_metadata')
        now = now or datetime.now(UTC)
        normalized = ' '.join(canonical(content).casefold().split())
        digest = hashlib.sha256(normalized.encode()).hexdigest()
        return bounded_retention(cls(uuid4().hex, user_id, zone, content, now, now, 0, is_pinned,
                   source_type, utility_score, digest, resolved, float(stability_days)))


def reinforce(item, now, *, cooldown_hours=DEFAULT_COOLDOWN_HOURS, boost=DEFAULT_BOOST):
    if not math.isfinite(cooldown_hours) or cooldown_hours < 0:
        raise ValueError('invalid_cooldown')
    if not math.isfinite(boost) or boost < 1.0:
        raise ValueError('invalid_boost')
    item = bounded_retention(item)
    previous = item.last_reinforced_at or item.last_accessed_at
    # Even explicit/deep reinforcement must be idempotent for the same access event.
    if item.last_reinforced_at is not None and now <= item.last_reinforced_at:
        return item
    if now < item.last_accessed_at:
        return item
    if cooldown_hours > 0 and (now - previous).total_seconds() < cooldown_hours * 3600:
        return replace(item, last_accessed_at=now, last_reinforced_at=previous)
    return replace(item, last_accessed_at=now, last_reinforced_at=now,
                   access_count=item.access_count + 1, stability_days=min(MAX_STABILITY_DAYS, item.stability_days * boost))


def retention_score(item, now, *, half_life_days=None) -> float:
    item = bounded_retention(item)
    half_life = item.stability_days if half_life_days is None else half_life_days
    if not math.isfinite(half_life) or half_life <= 0:
        raise ValueError('invalid_half_life')
    if idle_expired(item, now):
        return 0.0
    days = max(0.0, (now - item.last_accessed_at).total_seconds() / 86400)
    decay = math.exp(-math.log(2) * days / half_life)
    count = item.access_count
    # Keep the audit counter intact; math.log handles arbitrarily large Python ints.
    # Invalid legacy counters cannot poison ranking with NaN/Infinity.
    if not isinstance(count, int) and (not isinstance(count, float) or not math.isfinite(count)):
        count = 0
    strength = math.log(1 + max(0, count))
    return decay * SOURCE_WEIGHTS[item.source_type] * (0.25 + 0.75 * item.utility_score) * (1 + strength)


class Archive:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.manifest = self.root / 'manifest.json'

    @contextmanager
    def _locked(self):
        self.root.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.root / '.archive.lock.sqlite', timeout=60)) as db:
            db.execute('BEGIN IMMEDIATE')
            yield

    def _read(self):
        if self.manifest.exists():
            return json.loads(self.manifest.read_text(encoding='utf-8'))
        return {'version': 1, 'files': {}}

    def _write(self, data):
        self.root.mkdir(parents=True, exist_ok=True)
        self._atomic(self.manifest, json.dumps(data, indent=2, ensure_ascii=False, sort_keys=True) + '\n')

    @staticmethod
    def _atomic(path, content):
        tmp = path.with_name(f'.{path.name}.{uuid4().hex}.tmp')
        try:
            tmp.write_bytes(content.encode())
            tmp.replace(path)
        finally:
            tmp.unlink(missing_ok=True)

    def _path(self, zone, memory_id):
        key = f'{safe_identifier(zone)}/{safe_identifier(memory_id)}.md'
        path = self.root / key
        if path.resolve() != path:
            raise ValueError('unsafe_archive_path')
        return key, path

    def save(self, item, synchronize=None):
        if unsafe_reason(item.content):
            raise ValueError('unsafe_archive_content')
        key, path = self._path(item.zone, item.memory_id)
        markdown = f'# Case {item.memory_id}\n\n{item.content.strip("\n")}\n'
        digest = hashlib.sha256(markdown.encode()).hexdigest()
        with self._locked():
            data = self._read()
            entry = data['files'].get(key)
            if entry and entry['user_id'] != item.user_id:
                raise ValueError('archive_owner_mismatch')
            if entry and entry['sha256'] == digest and entry['synchronized'] and path.exists() and hashlib.sha256(path.read_bytes()).hexdigest() == digest:
                return False
            path.parent.mkdir(parents=True, exist_ok=True)
            self._atomic(path, markdown)
            entry = {'user_id': item.user_id, 'sha256': digest, 'synchronized': False}
            data['files'][key] = entry
            self._write(data)
            if synchronize:
                synchronize(item, path)
            entry['synchronized'] = True
            self._write(data)
            return True

    def list_items(self, user_id):
        with self._locked():
            return [{'path': key, **value} for key, value in sorted(self._read()['files'].items()) if value['user_id'] == user_id]

    def count_items(self, user_id=None):
        with self._locked():
            entries = self._read()['files'].values()
            return sum(user_id is None or entry['user_id'] == user_id for entry in entries)

    def delete(self, user_id, zone, memory_id):
        key, path = self._path(zone, memory_id)
        with self._locked():
            data = self._read()
            value = data['files'].get(key)
            if not value or value['user_id'] != user_id:
                return False
            path.unlink(missing_ok=True)
            del data['files'][key]
            self._write(data)
            return True


class MemoryRetentionEngine:
    def __init__(self, memory, archive, *, sync_archive=None, on_change=None):
        self.memory, self.archive = memory, archive
        self.sync_archive, self.on_change = sync_archive, on_change
        self._lock = RLock()

    def prune_and_archive(self, user_id, zone, *, max_items=500, min_score=DEFAULT_PRUNE_MIN_SCORE, promote_threshold=4, now=None):
        if max_items < 0 or min_score < 0 or promote_threshold < 1:
            raise ValueError('invalid_retention_policy')
        now = now or datetime.now(UTC)
        with self._lock:
            return self._apply(user_id, zone, max_items, min_score, promote_threshold, now)

    def _apply(self, user_id, zone, max_items, min_score, promote_threshold, now):
        items = self.memory.list_items(user_id, zone)
        promoted, candidates, audit = [], [], []
        expired_ready = []
        protected = 0
        for item in items:
            pinned = item.is_pinned or item.source_type == 'verified_case'
            if idle_expired(item, now):
                try:
                    # False means an identical verified snapshot already exists, also safe.
                    self.archive.save(item, self.sync_archive)
                except Exception:
                    audit.append({'id': item.memory_id, 'action': 'archive_expired_deferred'})
                    continue
                expired_ready.append(item.memory_id)
                continue
            promote = item.resolved or item.access_count >= promote_threshold
            if promote and self.archive.save(item, self.sync_archive):
                promoted.append(item.memory_id)
                audit.append({'id': item.memory_id, 'action': 'promoted'})
                if self.on_change:
                    self.on_change()
            if pinned:
                protected += 1
                continue
            candidates.append((retention_score(item, now), item.memory_id))
        candidates.sort(reverse=True)
        delete = [mid for index, (score, mid) in enumerate(candidates)
                  if score < min_score or index >= max_items - protected]
        expired_removed = self.memory.delete_ids(user_id, expired_ready) if expired_ready else []
        removed = self.memory.delete_ids(user_id, delete) if delete else []
        audit.extend({'id': mid, 'action': 'archived_expired'} for mid in expired_removed)
        audit.extend({'id': mid, 'action': 'deleted'} for mid in removed)
        removed = expired_removed + removed
        if removed and self.on_change:
            self.on_change()
        return {'deleted': removed, 'promoted': promoted, 'audit': audit, 'protected': protected}
