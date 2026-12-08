"""Bounded process-local working sets and deterministic topical decisions."""
from collections import OrderedDict, deque
from dataclasses import dataclass, field, replace
import math
import re
from threading import RLock

from .security import canonical


@dataclass(frozen=True, slots=True)
class Evidence:
    source: str
    text: str
    score: float
    collection: str = 'kb_docs_v1'
    chunk_id: str | None = field(default=None, compare=False, repr=False)
    parent_id: str | None = field(default=None, compare=False, repr=False)
    work_id: str | None = field(default=None, compare=False, repr=False)


@dataclass(frozen=True, slots=True)
class Turn:
    text: str
    resolved: bool = False
    utility_score: float = 0.0


_WORD = re.compile(r'[a-zA-Z0-9]+(?:[._-][a-zA-Z0-9]+)*|[\u3400-\u9fff]+')
_ENTITY = re.compile(r'\b(?:[A-Z][A-Za-z0-9_.-]{2,}|[A-Za-z]+[_-]\d+|[45]\d{2})\b')
_GREETING = re.compile(r'(?:hi|hello|thanks(?: a lot)?|thank you|ok(?:ay)?|你好|您好|谢谢(?:你)?|多谢|收到|好的)[.!！?？。\s]*\Z', re.I)
_FORMAT = re.compile(r'(?i)(?:请)?(?:把上面|把这些|将上文|改成|转换成|总结|用|翻译|润色|格式化)|(?:reformat|summarize|translate|rewrite|make it|convert it)\b')
_PARAMETER = re.compile(r'(?i)^(?:请)?(?:把|将|改|换).{0,28}(?:为|成|到)\s*\d+\s*(?:[\u3400-\u9fff]+|[a-z]+)?[。.! ]*$|^(?:what if|set|change|increase|decrease)\b.{0,40}\d+\s*(?:[a-z]+)?[.? ]*$')
_STOP = set('an a the how why what to and please can you fix system error with'.split())


def terms(text: str) -> set[str]:
    result = set()
    for raw in _WORD.findall(canonical(text[:4096])):
        if '\u3400' <= raw[0] <= '\u9fff':
            result.update(raw[i:i+2] for i in range(max(1, len(raw)-1)))
        else:
            term = raw.casefold().strip('._-')
            if term and term not in _STOP:
                result.add(term)
    return result


def fingerprint(query: str) -> str:
    # Keep numbers, versions and error-code delimiters in the key.
    return ' '.join(re.findall(r'[\w.-]+', canonical(query).casefold().strip().rstrip('.?!。！？')))


def should_refresh_rag(query: str, mode: str = 'auto', *, force: bool = False,
                       working_set: tuple[Evidence, ...] = (), similarity_threshold: float = 0.27) -> bool:
    if mode not in {'auto', 'strict', 'off'}:
        raise ValueError('invalid_rag_mode')
    if force or mode == 'strict':
        return True
    if mode == 'off':
        return False
    text = canonical(query[:4096]).strip()
    query_terms = terms(text)
    if not query_terms or _GREETING.fullmatch(text):
        return False
    if _FORMAT.match(text) and not _ENTITY.search(text):
        return False
    if not working_set:
        return True
    combined = ' '.join(f'{e.source} {e.text[:2000]}' for e in working_set)
    known = terms(combined)
    # Ignore sentence-initial title case, a common source of spurious entities.
    entities = {m.group().casefold() for m in _ENTITY.finditer(text)
                if m.start() or any(c.isdigit() for c in m.group()) or m.group().isupper()}
    if entities - known:
        return True
    if _PARAMETER.fullmatch(text):
        return False
    # Overlap coefficient favors shorter follow-ups inside a larger evidence set.
    overlap = len(query_terms & known) / max(1, min(len(query_terms), len(known)))
    return overlap < similarity_threshold


class HotCache:
    def __init__(self, *, max_l1: int = 1024, max_l2: int = 256, hot_threshold: int = 2):
        if min(max_l1, max_l2, hot_threshold) < 1:
            raise ValueError('invalid_cache_size')
        self.max_l1, self.max_l2, self.hot_threshold = max_l1, max_l2, hot_threshold
        self._l1, self._l2, self._frequency = OrderedDict(), OrderedDict(), OrderedDict()
        self._stats = {'l1_hits': 0, 'l1_lookups': 0, 'l2_hits': 0, 'l2_lookups': 0}
        self._lock = RLock()

    @staticmethod
    def _put(cache, key, value, capacity):
        cache[key] = value
        cache.move_to_end(key)
        while len(cache) > capacity:
            cache.popitem(last=False)

    def _lookup(self, cache, key, tier):
        with self._lock:
            self._stats[f'{tier}_lookups'] += 1
            value = cache.get(key)
            if value is not None:
                cache.move_to_end(key)
                self._stats[f'{tier}_hits'] += 1
            return value

    def get_session(self, user_id, session_id, epoch):
        return self._lookup(self._l1, (user_id, session_id, epoch), 'l1')

    def put_session(self, user_id, session_id, epoch, evidence):
        with self._lock:
            self._put(self._l1, (user_id, session_id, epoch), tuple(evidence), self.max_l1)

    def get_hot(self, query, epoch, scope='public'):
        return self._lookup(self._l2, (scope, epoch, fingerprint(query)), 'l2')

    def observe(self, query, epoch, scope, evidence):
        key = (scope, epoch, fingerprint(query))
        if not key[-1] or not evidence:
            return
        with self._lock:
            count = min(self.hot_threshold, self._frequency.get(key, 0) + 1)
            self._put(self._frequency, key, count, self.max_l2 * 4)
            if count >= self.hot_threshold:
                self._put(self._l2, key, tuple(evidence), self.max_l2)

    def stats(self):
        with self._lock:
            data = dict(self._stats)
            for tier in ('l1', 'l2'):
                data[f'{tier}_hit_rate'] = data[f'{tier}_hits'] / max(1, data[f'{tier}_lookups'])
            return data


def estimate_tokens(text: str) -> int:
    # Deterministic budget estimator: one CJK character or four other code points.
    cjk = sum('\u3400' <= char <= '\u9fff' for char in text)
    return cjk + math.ceil((len(text) - cjk) / 4)


class ContextManager:
    def __init__(self, *, max_context_tokens=8192, max_turns=24, keep_recent=6,
                 soft_ratio=.60, max_sessions=1024, max_archive_queue=1024):
        if not (0 < soft_ratio <= 1 and 0 < keep_recent <= max_turns and min(max_context_tokens, max_sessions, max_archive_queue) > 0):
            raise ValueError('invalid_context_budget')
        self.soft_limit = max(1, int(max_context_tokens * soft_ratio))
        self.soft_turn_limit = max(1, math.floor(max_turns * soft_ratio))
        self.keep_recent, self.max_sessions = keep_recent, max_sessions
        self._history = OrderedDict()
        self._archive = deque(maxlen=max_archive_queue)
        self.dropped_archive_candidates = 0
        self._lock = RLock()

    def _queue(self, owner, session, turns):
        from .security import unsafe_reason
        for turn in turns:
            if (turn.resolved or turn.utility_score >= .7) and not unsafe_reason(turn.text):
                if len(self._archive) == self._archive.maxlen:
                    self.dropped_archive_candidates += 1
                self._archive.append((owner, session, turn))

    def append(self, user_id, session_id, turn: Turn):
        from .security import unsafe_reason
        if unsafe_reason(turn.text):
            return
        with self._lock:
            key = (user_id, session_id)
            turns = self._history.setdefault(key, [])
            self._history.move_to_end(key)
            while len(self._history) > self.max_sessions:
                (owner, session), expired = self._history.popitem(last=False)
                self._queue(owner, session, expired)
            turns.append(turn)
            if len(turns) > self.soft_turn_limit or sum(estimate_tokens(t.text) for t in turns) > self.soft_limit:
                retained_turns = min(self.keep_recent, self.soft_turn_limit)
                remove = max(0, len(turns) - retained_turns)
                total = sum(estimate_tokens(t.text) for t in turns[remove:])
                while total > self.soft_limit and remove + 1 < len(turns):
                    total -= estimate_tokens(turns[remove].text)
                    remove += 1
                self._queue(user_id, session_id, turns[:remove])
                del turns[:remove]
                if estimate_tokens(turns[-1].text) > self.soft_limit:
                    oversized = turns[-1]
                    self._queue(user_id, session_id, [oversized])
                    suffix = oversized.text[-self.soft_limit*4:]
                    while estimate_tokens(suffix) > self.soft_limit:
                        suffix = suffix[1:]
                    turns[-1] = replace(oversized, text=suffix, resolved=False, utility_score=0)

    def history(self, user_id, session_id):
        with self._lock:
            return tuple(self._history.get((user_id, session_id), ()))

    def drain_archive(self):
        with self._lock:
            batch = list(self._archive)
            self._archive.clear()
            return batch

    def requeue_archive(self, batch):
        with self._lock:
            for owner, session, turn in batch:
                self._queue(owner, session, [turn])
