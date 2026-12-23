"""Deterministic SQLite TF-IDF repository and optional Mem0 vector adapter."""
from collections import Counter
from concurrent.futures import Future
from dataclasses import asdict, replace
from datetime import UTC, datetime
import json
import math
import re
import sqlite3
from threading import Lock, RLock, Thread

from .context_cache import terms
from .retention import DEFAULT_BOOST, DEFAULT_COOLDOWN_HOURS, MemoryItem, bounded_retention, reinforce
from .security import canonical, safe_identifier, unsafe_reason

_MEMORY = 'mem0_longterm_v1'
_HIGH_SIMILARITY = .78
_REPLACEMENT = re.compile(r'改用|改为|不再|放弃|换成|更新为|改看|升级到|升到|降级到|切换为|切到|迁移到|改为使用')
_TOPIC_PREFIX = re.compile(r'\s*(?:(?:排障|排查|诊断)(?:时|的时候)?)?\s*\Z')
_NEGATION = re.compile(r'不再|不要|不使用|不看|不希望|禁止|避免|\b(?:not|no|never|avoid|disable)\b', re.I)
_LITERAL = re.compile(r'[a-z0-9]+(?:[._-][a-z0-9]+)*')
_POLARITY = re.compile(r'不再|不要|不使用|不看|不希望|禁止|避免|不允许|没(?:有)?|未|无|非|取消|改为|换成|升级|降级|允许|可以|使用|启用', re.I)

def _bigrams(text):
    compact = re.sub(r'[\W_]+', '', canonical(text).casefold(), flags=re.UNICODE)
    return {compact[i:i + 2] for i in range(len(compact) - 1)} if len(compact) > 1 else set()


def _jaccard(left, right):
    if not left or not right:
        return 0.0
    return len(left & right) / len(left | right)
_STATE_TRANSITION = re.compile(
    r'^(?P<subj>[^，,。；;]{2,28}?)\s*(?:版本)?(?:已经?)?'
    r'(?:从|由)\s*[A-Za-z0-9._-]+\s*(?:升级到|升到|更新到|切换为|切到|改为|变为|迁移到)\s*[A-Za-z0-9._-]+'
)


def _reconciliation_terms(content):
    # Treat common variants of this topic-introducing phrase identically.
    return terms(re.sub(r'(排障|排查|诊断)(?:时|的时候)', r'\1', canonical(content)))


def _similarity(left, right):
    if not left or not right:
        return 0.
    return len(left & right) / math.sqrt(len(left) * len(right))


def _topic_update(content, old_content):
    # A short old preference may share few terms with the full replacement sentence.
    # Match the explicitly negated topic instead of sharing generic words like "看".
    negative = re.search(r'(?:不再|放弃)(?:优先|继续|使用|查看|关注|看|用)?\s*([^，,。；;]+)', content)
    if negative:
        previous = _REPLACEMENT.split(negative[1], maxsplit=1)[0]
        topic = terms(previous)
        if topic and topic <= terms(old_content):
            return True
    marker = _REPLACEMENT.search(content)
    if marker:
        prefix = re.split(r'[，,。；;]', content[:marker.start()])[-1]
        prefix = re.sub(r'(?:已经?|已)?(?:从|由)\s*[A-Za-z0-9._-]+\s*$', '', prefix).strip()
        topic = terms(_TOPIC_PREFIX.sub('', prefix))
        if topic and topic <= terms(old_content):
            return True
    transition = _STATE_TRANSITION.search(content)
    if transition:
        topic = terms(transition.group('subj'))
        if topic and topic <= terms(old_content):
            return True
    return False


def _default_decision(content, ranked):
    normalized = canonical(content).casefold()
    replacements = tuple(_REPLACEMENT.findall(normalized))
    for old, score in ranked:
        old_text = canonical(old.content).casefold()
        if (score >= _HIGH_SIMILARITY and replacements == tuple(_REPLACEMENT.findall(old_text))
                and bool(_NEGATION.search(normalized)) == bool(_NEGATION.search(old_text))):
            new_words, old_words = _reconciliation_terms(normalized), _reconciliation_terms(old_text)
            new_literals, old_literals = set(_LITERAL.findall(normalized)), set(_LITERAL.findall(old_text))
            same_polarity = tuple(_POLARITY.findall(normalized)) == tuple(_POLARITY.findall(old_text))
            if (new_literals == old_literals and same_polarity and not replacements
                    and (score >= _HIGH_SIMILARITY or _jaccard(_bigrams(normalized), _bigrams(old_text)) >= .72)):
                return 'NOOP', old.memory_id
            if ((new_words <= old_words and new_literals <= old_literals) or
                    (new_literals == old_literals and new_literals and len(new_words & old_words) >= 3)):
                return 'NOOP', old.memory_id
    if replacements or _STATE_TRANSITION.search(normalized):
        for old, score in ranked:
            old_text = canonical(old.content).casefold()
            if _topic_update(normalized, old_text) or (score >= _HIGH_SIMILARITY and not _REPLACEMENT.search(old_text)):
                return 'UPDATE', old.memory_id
    return 'ADD', None


def exact_memory_match(query, content):
    """Match a normalized phrase anywhere, but never a fragment of an ASCII ID."""
    needle = canonical(query).strip().casefold()
    if not needle:
        return False
    left = r'(?<![a-z0-9])' if needle[0].isascii() and needle[0].isalnum() else ''
    right = r'(?![a-z0-9])' if needle[-1].isascii() and needle[-1].isalnum() else ''
    return re.search(left + re.escape(needle) + right, canonical(content).casefold()) is not None


class SQLiteMemoryAdapter:
    def __init__(self, path, *, reconciler=None):
        self.reconciler = reconciler
        self._db = sqlite3.connect(path, check_same_thread=False, timeout=10)
        self._lock = RLock()
        self._db.execute('PRAGMA journal_mode = WAL')
        self._db.execute('''CREATE TABLE IF NOT EXISTS memories (
            user_id TEXT NOT NULL, zone TEXT NOT NULL, id TEXT PRIMARY KEY,
            digest TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(user_id, zone, digest)
        )''')
        self._db.commit()

    def close(self):
        self._db.close()

    @staticmethod
    def _encode(item):
        data = asdict(bounded_retention(item))
        for field in ('created_at', 'last_accessed_at', 'last_reinforced_at'):
            if data[field] is not None:
                data[field] = data[field].isoformat()
        return json.dumps(data, ensure_ascii=False)

    @staticmethod
    def _decode(payload):
        data = json.loads(payload)
        for field in ('created_at', 'last_accessed_at'):
            data[field] = datetime.fromisoformat(data[field])
        if 'last_reinforced_at' not in data:
            data['last_reinforced_at'] = data['last_accessed_at']
        elif data['last_reinforced_at'] is not None:
            data['last_reinforced_at'] = datetime.fromisoformat(data['last_reinforced_at'])
        return bounded_retention(MemoryItem(**data))

    def upsert(self, item, *, reconcile=True):
        return self._upsert(item, reconcile=reconcile)

    def _upsert(self, item, *, synchronize=None, reconcile=True):
        item = bounded_retention(item)
        for value in (item.user_id, item.zone, item.memory_id):
            safe_identifier(value)
        if unsafe_reason(item.content):
            raise ValueError('unsafe_memory_content')
        with self._lock, self._db:
            # Reserve the SQLite writer before reading candidates, including across processes.
            self._db.execute('BEGIN IMMEDIATE')
            items = self.list_items(item.user_id, item.zone)
            old = next((row for row in items if row.content_hash == item.content_hash), None)
            if old is not None:
                action = 'NOOP'
                result = self._merge_metadata(old, item) if reconcile else old
                if not reconcile and old.memory_id != item.memory_id:
                    # Import must never update or synchronize a pre-existing row.
                    return old
            elif reconcile:
                action, old, result = self._reconcile(item, items)
            else:
                action, result = 'ADD', item
            if action == 'DELETE':
                self._db.execute('DELETE FROM memories WHERE user_id=? AND zone=? AND id=?',
                                 (old.user_id, old.zone, old.memory_id))
            if action in {'ADD', 'DELETE'}:
                self._db.execute('INSERT INTO memories VALUES (?, ?, ?, ?, ?)',
                                 (result.user_id, result.zone, result.memory_id, result.content_hash, self._encode(result)))
            elif result != old:
                self._save(result)
            if synchronize is not None:
                synchronize(action, old, result)
            return result

    @staticmethod
    def _merge_metadata(old, item):
        return replace(old, utility_score=max(old.utility_score, item.utility_score),
                       resolved=old.resolved or item.resolved,
                       is_pinned=old.is_pinned or item.is_pinned,
                       source_type='verified_case' if 'verified_case' in (old.source_type, item.source_type) else old.source_type,
                       stability_days=max(old.stability_days, item.stability_days))

    def _reconcile(self, item, items):
        query = _reconciliation_terms(item.content)
        ranked = sorted(((old, _similarity(query, _reconciliation_terms(old.content))) for old in items),
                        key=lambda match: (-match[1], match[0].memory_id))[:3]
        scoped = {old.memory_id: old for old, _ in ranked}
        merged = None
        if self.reconciler is None:
            action, target = _default_decision(item.content, ranked)
        else:
            decision = self.reconciler(item.content, tuple(scoped.values()))
            if not isinstance(decision, dict) or decision.get('action') not in ('ADD', 'UPDATE', 'DELETE', 'NOOP'):
                raise ValueError('invalid_reconciliation_action')
            action, target, merged = decision['action'], decision.get('target_id'), decision.get('merged_content')
        if action in {'UPDATE', 'DELETE', 'NOOP'} and (not isinstance(target, str) or target not in scoped):
            raise ValueError('invalid_reconciliation_target')
        old = scoped.get(target) if action in {'UPDATE', 'DELETE', 'NOOP'} else None
        if action == 'NOOP':
            return action, old, self._merge_metadata(old, item)
        if merged is not None:
            if not isinstance(merged, str) or unsafe_reason(merged):
                raise ValueError('unsafe_memory_content')
            content = MemoryItem.create(item.user_id, item.zone, merged)
            item = replace(item, content=content.content, content_hash=content.content_hash)
        if action == 'UPDATE':
            item = replace(self._merge_metadata(old, item), content=item.content, content_hash=item.content_hash)
        return action, old, item

    def _save(self, item):
        self._db.execute('UPDATE memories SET digest=?, payload=? WHERE user_id=? AND zone=? AND id=?',
                         (item.content_hash, self._encode(item), item.user_id, item.zone, item.memory_id))

    def update_item(self, user_id, memory_id, *, reinforce_now=False, **changes):
        return self._update_item(user_id, memory_id, reinforce_now=reinforce_now, changes=changes)

    def _update_item(self, user_id, memory_id, *, reinforce_now, changes, synchronize=None):
        safe_identifier(user_id)
        safe_identifier(memory_id)
        editable = {'zone', 'content', 'source_type', 'utility_score', 'stability_days', 'is_pinned', 'resolved'}
        if changes.keys() - editable:
            raise ValueError('invalid_memory_fields')
        with self._lock, self._db:
            self._db.execute('BEGIN IMMEDIATE')
            row = self._db.execute('SELECT payload FROM memories WHERE user_id=? AND id=?',
                                   (user_id, memory_id)).fetchone()
            if row is None:
                return None
            old = self._decode(row[0])
            item = replace(old, **changes)
            fresh = MemoryItem.create(user_id, item.zone, item.content, source_type=item.source_type,
                                      utility_score=item.utility_score, stability_days=item.stability_days)
            if unsafe_reason(item.content):
                raise ValueError('unsafe_memory_content')
            item = bounded_retention(replace(item, content_hash=fresh.content_hash))
            if reinforce_now:
                now = datetime.now(UTC)
                if old.last_accessed_at.tzinfo is None:
                    now = now.replace(tzinfo=None)
                item = reinforce(item, max(now, old.last_accessed_at), cooldown_hours=0.0, boost=DEFAULT_BOOST)
            if item != old:
                try:
                    self._db.execute('UPDATE memories SET zone=?, digest=?, payload=? WHERE user_id=? AND id=?',
                                     (item.zone, item.content_hash, self._encode(item), user_id, memory_id))
                except sqlite3.IntegrityError as error:
                    raise ValueError('duplicate_memory_content') from error
                if synchronize is not None:
                    synchronize(old, item)
            return item

    def clamp_retention_metadata(self, *, dry_run=True):
        """Explicit non-destructive legacy repair; callers should back up SQLite first."""
        changed = []
        with self._lock, self._db:
            self._db.execute('BEGIN IMMEDIATE')
            for mid, payload in self._db.execute('SELECT id, payload FROM memories').fetchall():
                raw = json.loads(payload)
                item = self._decode(payload)
                normalized = json.loads(self._encode(item))
                if any(raw.get(key) != normalized.get(key) for key in ('stability_days', 'utility_score')):
                    changed.append(mid)
                    if not dry_run:
                        self._db.execute('UPDATE memories SET payload=? WHERE id=?', (self._encode(item), mid))
        return {'dry_run': dry_run, 'changed': len(changed), 'memory_ids': changed}

    def list_items(self, user_id, zone=None):
        safe_identifier(user_id)
        sql = 'SELECT payload FROM memories WHERE user_id=?'
        args = [user_id]
        if zone is not None:
            args.append(safe_identifier(zone))
            sql += ' AND zone=?'
        with self._lock:
            return [self._decode(row[0]) for row in self._db.execute(sql + ' ORDER BY id', args)]

    def list_users(self):
        with self._lock:
            return [row[0] for row in self._db.execute('SELECT DISTINCT user_id FROM memories ORDER BY user_id')]

    def list_owners(self):
        """Summarize active memories by owner and zone without reading their content."""
        with self._lock:
            rows = self._db.execute('''
                SELECT user_id, zone, COUNT(*), COUNT(CASE WHEN json_extract(payload, '$.is_pinned') THEN 1 END)
                FROM memories GROUP BY user_id, zone ORDER BY user_id, zone
            ''')
            return [{'user_id': user_id, 'zone': zone, 'count': count, 'pinned': pinned}
                    for user_id, zone, count, pinned in rows]

    def list_all_items(self, *, limit=100, offset=0):
        """Read a page across owners, newest access first."""
        with self._lock:
            rows = self._db.execute('''
                SELECT payload FROM memories
                ORDER BY julianday(json_extract(payload, '$.last_accessed_at')) DESC,
                         julianday(json_extract(payload, '$.created_at')) DESC, id
                LIMIT ? OFFSET ?
            ''', (limit, offset))
            return [self._decode(row[0]) for row in rows]

    def delete_ids(self, user_id, ids):
        return self._delete_ids(user_id, ids)

    def _delete_ids(self, user_id, ids, synchronize=None):
        safe_identifier(user_id)
        valid_ids = [safe_identifier(mid) for mid in ids]
        with self._lock, self._db:
            self._db.execute('BEGIN IMMEDIATE')
            removed = [mid for mid in valid_ids if self._db.execute(
                'DELETE FROM memories WHERE user_id=? AND id=?', (user_id, mid)).rowcount]
            if removed and synchronize is not None:
                synchronize(user_id, removed)
            return removed

    def touch_ids(self, user_id, ids, *, now=None, cooldown_hours=12.0, boost=1.6):
        safe_identifier(user_id)
        valid_ids = dict.fromkeys(safe_identifier(mid) for mid in ids)
        timestamp = now or datetime.now(UTC)
        touched = {}
        with self._lock, self._db:
            self._db.execute('BEGIN IMMEDIATE')
            for mid in valid_ids:
                row = self._db.execute('SELECT payload FROM memories WHERE user_id=? AND id=?',
                                       (user_id, mid)).fetchone()
                if row is not None:
                    item = reinforce(self._decode(row[0]), timestamp, cooldown_hours=cooldown_hours, boost=boost)
                    self._save(item)
                    touched[mid] = item
        return touched

    def search(self, user_id, query, *, limit=5, zone=None, touch=False):
        if limit <= 0:
            return []
        with self._lock:
            items = self.list_items(user_id, zone)
            documents = [terms(item.content) for item in items]
            relevant = terms(query)
            if not relevant or not documents:
                return []
            df = Counter(term for words in documents for term in words)
            weighted = {term: (1 + math.log((1 + len(items)) / (1 + count)))**2 for term, count in df.items()}
            query_norm = sum(weighted.get(term, 1) for term in relevant)
            results = []
            for item, words in zip(items, documents, strict=True):
                numerator = sum(weighted[term] for term in relevant & words)
                exact = exact_memory_match(query, item.content)
                if numerator or exact:
                    doc_norm = sum(weighted[term] for term in words)
                    score = numerator / math.sqrt(query_norm * doc_norm) if numerator else 0.
                    # Long summaries dilute cosine scores and terms() indexes only the
                    # first 4096 chars. A full-content exact hit must survive recall's
                    # default .25 threshold without bypassing stricter policy settings.
                    results.append((item, max(.5 if exact else 0., score), score))
            results.sort(key=lambda result: (not exact_memory_match(query, result[0].content),
                                             -result[2], result[0].memory_id))
            ranked = [(item, score) for item, score, _ in results[:limit]]
            if touch:
                touched = self.touch_ids(user_id, (item.memory_id for item, _ in ranked))
                return [(touched[item.memory_id], score) for item, score in ranked if item.memory_id in touched]
            return ranked

    def sync_archive(self, item, path):
        # The offline active store already indexes the source, and verifies ownership.
        if not any(x.memory_id == item.memory_id for x in self.list_items(item.user_id, item.zone)):
            raise ValueError('archive_item_not_indexed')


class Mem0Adapter:
    """Mem0 indexes content. SQLite preserves exact IDs and retention metadata.

    Raw Mem0 operations use deterministic ownership metadata and never forward
    model-supplied filters. Provision a dedicated collection and backend token.
    """
    def __init__(self, path, config, *, client=None, reconciler=None, rerank=None,
                 rerank_timeout=1.8, rerank_top=15, rerank_max_chars=None):
        self.rerank = rerank
        self.rerank_timeout = rerank_timeout
        self.rerank_top = rerank_top
        self.rerank_max_chars = rerank_max_chars
        self._rerank_slot = Lock()
        self.metadata = SQLiteMemoryAdapter(path, reconciler=reconciler)
        if client is None:
            from mem0 import Memory
            if config['vector_store']['provider'] != 'milvus' or config['vector_store']['config']['collection_name'] != _MEMORY:
                raise ValueError('invalid_memory_collection')
            client = Memory.from_config(config)
        self.client = client

    def close(self):
        self.metadata.close()

    def list_items(self, user_id, zone=None):
        return self.metadata.list_items(user_id, zone)

    def list_users(self):
        return self.metadata.list_users()

    def list_owners(self):
        return self.metadata.list_owners()

    def list_all_items(self, *, limit=100, offset=0):
        return self.metadata.list_all_items(limit=limit, offset=offset)

    def _remote_matches(self, user_id):
        result = self.client.get_all(user_id=user_id, limit=1000)
        return result['results'] if isinstance(result, dict) else result

    @staticmethod
    def _belongs(row, user_id, local_id=None):
        metadata = row.get('metadata') or {}
        return metadata.get('owner') == user_id and (local_id is None or metadata.get('local_id') == local_id)

    def upsert(self, item, *, reconcile=True):
        return self.metadata._upsert(item, synchronize=self._synchronize, reconcile=reconcile)

    def update_item(self, user_id, memory_id, *, reinforce_now=False, **changes):
        return self.metadata._update_item(user_id, memory_id, reinforce_now=reinforce_now, changes=changes,
                                          synchronize=self._synchronize_edit)

    def _synchronize_edit(self, old, item):
        if (old.zone, old.content) == (item.zone, item.content):
            return  # Retention policy metadata is authoritative in SQLite.
        rows = [row for row in self._remote_matches(item.user_id) if self._belongs(row, item.user_id, item.memory_id)]
        current = [row for row in rows if row['metadata'].get('zone') == item.zone]
        undo = []
        try:
            if current:
                for row in current:
                    previous = row.get('memory', old.content)
                    undo.append(lambda rid=row['id'], text=previous: self.client.update(rid, text))
                    self.client.update(row['id'], item.content)
            else:
                result = self.client.add(item.content, user_id=item.user_id, infer=False,
                                         metadata={'owner': item.user_id, 'local_id': item.memory_id, 'zone': item.zone})
                added = result['results'] if isinstance(result, dict) else result
                for row in added:
                    undo.append(lambda rid=row['id']: self.client.delete(rid))
            for row in rows:
                zone = row['metadata'].get('zone')
                if zone != item.zone:
                    previous = row.get('memory', old.content)
                    undo.append(lambda text=previous, zone=zone: self.client.add(
                        text, user_id=old.user_id, infer=False,
                        metadata={'owner': old.user_id, 'local_id': old.memory_id, 'zone': zone}))
                    self.client.delete(row['id'])
        except Exception:
            for restore in reversed(undo):
                try:
                    restore()
                except Exception:
                    # Preserve the initiating error and allow a subsequent retry to reconcile the remote rows.
                    continue
            raise

    def _synchronize(self, action, old, item):
        owner, zone = item.user_id, item.zone
        rows = [row for row in self._remote_matches(owner)
                if self._belongs(row, owner) and row['metadata'].get('zone') == zone]
        if action == 'DELETE':
            for row in rows:
                if self._belongs(row, owner, old.memory_id):
                    self.client.delete(row['id'])
        matches = [row for row in rows if self._belongs(row, owner, item.memory_id)]
        if matches:
            if action == 'UPDATE':
                for row in matches:
                    self.client.update(row['id'], item.content)
        else:
            self.client.add(item.content, user_id=owner, infer=False,
                            metadata={'owner': owner, 'local_id': item.memory_id, 'zone': zone})

    def search(self, user_id, query, *, limit=5, zone=None, touch=False):
        if limit <= 0:
            return []
        candidate_limit = max(limit * 3, 25)
        lexical = self.metadata.search(user_id, query, limit=candidate_limit, zone=zone, touch=False)
        known = {item.memory_id: item for item in self.list_items(user_id, zone)}
        try:
            result = self.client.search(query, user_id=user_id, limit=candidate_limit)
        except OSError:
            result = []  # The SQLite index still serves exact matches when Mem0 is unavailable.
        rows = result['results'] if isinstance(result, dict) else result
        vector = {}
        for row in rows:
            if not self._belongs(row, user_id):
                continue
            local_id = row['metadata'].get('local_id')
            item = known.get(local_id) if isinstance(local_id, str) else None
            if item is None or row['metadata'].get('zone') != item.zone:
                continue
            try:
                score = float(row.get('score', 0))
            except (TypeError, ValueError, OverflowError):
                continue
            if math.isfinite(score):
                vector[local_id] = max(score, vector.get(local_id, -math.inf))
        semantic = [(known[mid], score) for mid, score in sorted(vector.items(), key=lambda pair: (-pair[1], pair[0]))]
        fused = Counter()
        raw_best = {}
        for route in (lexical, semantic):
            candidates = [(item, score) for item, score in route
                          if known.get(item.memory_id) == item and not unsafe_reason(item.content)]
            for rank, (item, score) in enumerate(candidates, 1):
                fused[item.memory_id] += 1 / (60 + rank)
                raw_best[item.memory_id] = max(raw_best.get(item.memory_id, 0.), min(1., score))
        if not fused:
            return []
        rrf_max = max(fused.values())
        fusion_order = sorted(fused, key=lambda mid: (-fused[mid], -raw_best[mid], mid))
        scores = {mid: max(raw_best[mid], fused[mid] / rrf_max) for mid in fusion_order}
        base_order = sorted(fusion_order, key=lambda mid: -scores[mid])
        pool = fusion_order[:min(self.rerank_top, 15, max(limit * 2, 10))]
        if self.rerank and len(pool) > 1:
            reranked = self._rerank(query, [known[mid].content for mid in pool])
            if reranked is not None:
                for mid, score in zip(pool, reranked, strict=True):
                    scores[mid] = .7 * score + .3 * scores[mid]
                pool_ids = set(pool)
                base_order = sorted(pool, key=lambda mid: -scores[mid]) + [mid for mid in base_order if mid not in pool_ids]
        # Reserve candidate slots for exact local hits even when vectors or a
        # cross-encoder bury them. Keep reranker ordering among the selected rows;
        # memory_recall applies exact-first ordering before its retention blend.
        exact_ids = [mid for mid in base_order if exact_memory_match(query, known[mid].content)]
        exact_set = set(exact_ids)
        selected = set((exact_ids + [mid for mid in base_order if mid not in exact_set])[:limit])
        ranked = [(known[mid], max(.5 if mid in exact_ids else 0., scores[mid]))
                  for mid in base_order if mid in selected]
        if touch:
            touched = self.touch_ids(user_id, (item.memory_id for item, _ in ranked))
            return [(touched[item.memory_id], score) for item, score in ranked if item.memory_id in touched]
        return ranked

    def _rerank(self, query, texts):
        callback = self.rerank
        if not self._rerank_slot.acquire(blocking=False):
            return None
        result = Future()
        if self.rerank_max_chars is not None:
            texts = [text[:self.rerank_max_chars] for text in texts]

        def run():
            try:
                try:
                    scores = [float(score) for score in callback(query, texts)]
                finally:
                    self._rerank_slot.release()
            except Exception as error:
                result.set_exception(error)
            else:
                result.set_result(scores)

        try:
            Thread(target=run, daemon=True).start()
        except RuntimeError:
            self._rerank_slot.release()
            return None
        try:
            scores = result.result(timeout=self.rerank_timeout)
        except Exception:
            return None
        if len(scores) == len(texts) and all(map(math.isfinite, scores)):
            return [min(1., max(0., score)) for score in scores]
        return None

    def touch_ids(self, user_id, ids, *, now=None, cooldown_hours=12.0, boost=1.6):
        return self.metadata.touch_ids(user_id, ids, now=now, cooldown_hours=cooldown_hours, boost=boost)

    def delete_ids(self, user_id, ids):
        return self.metadata._delete_ids(user_id, sorted(set(ids)), self._delete_remote_ids)

    def _delete_remote_ids(self, user_id, ids):
        selected = set(ids)
        for row in self._remote_matches(user_id):
            if self._belongs(row, user_id) and row['metadata'].get('local_id') in selected:
                self.client.delete(row['id'])

    def delete_import_id(self, user_id, zone, memory_id):
        """Remove a ledger-owned import, including any remote orphan after a failed local commit."""
        for value in (user_id, zone, memory_id):
            safe_identifier(value)
        for row in self._remote_matches(user_id):
            if self._belongs(row, user_id, memory_id) and row['metadata'].get('zone') == zone:
                self.client.delete(row['id'])
        return self.metadata.delete_ids(user_id, [memory_id])

    def sync_archive(self, item, path):
        owner = safe_identifier(item.user_id)
        for row in self._remote_matches(owner):
            if self._belongs(row, owner, item.memory_id):
                self.client.update(row['id'], path.read_text(encoding='utf-8'))
                return
        self.client.add(path.read_text(encoding='utf-8'), user_id=owner, infer=False,
                        metadata={'owner': owner, 'local_id': item.memory_id, 'zone': item.zone})
