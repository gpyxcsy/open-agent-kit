"""RAG decision contract. Principals must originate at a trusted transport boundary."""
from dataclasses import dataclass
from datetime import UTC, datetime
from hashlib import sha256
from inspect import signature
from itertools import groupby
import json
import logging
import math
import os
import re
from threading import RLock

from .context_cache import ContextManager, Evidence, HotCache, Turn, estimate_tokens, should_refresh_rag
from .mem0_adapter import exact_memory_match
from .retention import (
    DEEP_BOOST, DEFAULT_BOOST, DEFAULT_COOLDOWN_HOURS, DEFAULT_PRUNE_MIN_SCORE, MAX_STABILITY_DAYS,
    MemoryItem, idle_expired, retention_score,
)
from .security import canonical, redact, safe_identifier, sanitize_comments, unsafe_reason

DOCS_COLLECTION = 'kb_docs_v1'
MEMORY_COLLECTION = 'mem0_longterm_v1'
PHILOSOPHY_COLLECTION = 'philosophy_chunks_v1'
PHILOSOPHY_EVIDENCE_TOKENS = 6200
_DEFAULT_EVIDENCE_BUDGET = object()
_MAX_RECALL_TOKENS = 4000
_BRIEF_ITEM_TOKENS = 120
MEMORY_POLICY_DEFAULTS = {
    'mem_default_stability_days': 30.0,
    'mem_deep_stability_days': 30.0,
    'mem_prune_min_score': DEFAULT_PRUNE_MIN_SCORE,
    'mem_resident_min_retention': .70,
    'mem_recall_min_score': .25,
    'mem_boost_factor': DEFAULT_BOOST,
    'mem_deep_boost_factor': DEEP_BOOST,
    'mem_cooldown_hours': DEFAULT_COOLDOWN_HOURS,
    'mem_max_items_per_zone': 500,
    'mem_auto_prune_on_write': False,
    'mem_default_recall_tokens': 1200,
    'mem_max_stability_days': 30.0,
}
MEMORY_POLICY_RANGES = {
    'mem_default_stability_days': (1.0, MAX_STABILITY_DAYS),
    'mem_deep_stability_days': (1.0, MAX_STABILITY_DAYS),
    'mem_prune_min_score': (.01, .80),
    'mem_resident_min_retention': (.20, .99),
    'mem_recall_min_score': (.01, .90),
    'mem_boost_factor': (1.0, 5.0),
    'mem_deep_boost_factor': (1.0, 5.0),
    'mem_cooldown_hours': (0.0, 168.0),
    'mem_max_items_per_zone': (10, 50000),
    'mem_default_recall_tokens': (200, _MAX_RECALL_TOKENS),
    'mem_max_stability_days': (1.0, float(MAX_STABILITY_DAYS)),
}
_LOG = logging.getLogger(__name__)


def normalize_memory_policy_value(key, value):
    expected = type(MEMORY_POLICY_DEFAULTS[key])
    valid_types = (int, float) if expected is float else (expected,)
    if type(value) not in valid_types:
        raise ValueError(f'{key} must be {expected.__name__}')
    if key in MEMORY_POLICY_RANGES:
        minimum, maximum = MEMORY_POLICY_RANGES[key]
        if not minimum <= value <= maximum:
            raise ValueError(f'{key} must be between {minimum} and {maximum}')
    return expected(value)

_PHILOSOPHY_AUTHOR_PLACEHOLDER = re.compile(
    r'作者未标|未知|kingsoft[- ]pdf|microsoft(?:\s*(?:帐户|账户))?|'
    r'lenovo|kdc|mvehu|weidong|user|admin|administrator|owner|wps|adobe|ssreader|unknown|none|'
    r'(?=[a-z0-9_-]*\d)[a-z0-9_-]{1,12}', re.I,
)
_PHILOSOPHY_MISSING_DETAIL = re.compile(
    r'未标页章|(?:版次|版本|页码|页章)未标|'
    r'(?:(?:版次|版本|印刷页|PDF\s*页序|页码)[、,，]\s*)*(?:版次|版本|印刷页|PDF\s*页序|页码)\s*均?未标', re.I,
)
_PHILOSOPHY_TYPE_HEADER = re.compile(
    r'^\[(正文|编者按|脚注|评论)(?:\s*·\s*([^\r\n]*))?\][ \t]*(?:\r?\n|$)'
)
_PHILOSOPHY_PAGE = r'第\s*[0-9一二三四五六七八九十百千万零〇两]+\s*页'
_PHILOSOPHY_BODY_PAGE = re.compile(rf'\(\s*({_PHILOSOPHY_PAGE})\s*\)')


def _clean_philosophy_evidence_row(row):
    text = row['text']
    if not text.startswith('[出处:'):
        return row
    header, _, body = text.partition('\n')
    header = header.rstrip()
    if not header.endswith(']'):
        return row
    identity, *location_fields = header[len('[出处:'):-1].split('|')
    identity = identity.strip()
    if identity.casefold().startswith('n/a/'):
        author, title = '', identity[4:].strip()
    else:
        author, separator, title = map(str.strip, identity.partition('/'))
        if not separator:
            author, title = '', author
    if _PHILOSOPHY_AUTHOR_PLACEHOLDER.fullmatch(canonical(author)):
        author = ''
    if title == '书名未标':
        title = ''
    if title and author and not title.startswith('《'):
        title = f'《{title}》'

    locations = [field for part in location_fields
                 if (field := part.strip()) and not _PHILOSOPHY_MISSING_DETAIL.fullmatch(canonical(field))]
    kind, edition = '', ''
    if marker := _PHILOSOPHY_TYPE_HEADER.match(body):
        kind, edition = marker[1], (marker[2] or '').strip()
        edition_key = canonical(edition)
        if edition_key.casefold() == 'ocr' or _PHILOSOPHY_MISSING_DETAIL.fullmatch(edition_key):
            edition = ''
        body = body[marker.end():]
        # The ingest header has one blank separator before the excerpt begins.
        if body.startswith('\r\n'):
            body = body[2:]
        elif body.startswith('\n'):
            body = body[1:]
    if not any(re.search(_PHILOSOPHY_PAGE, canonical(field)) for field in locations):
        if page := _PHILOSOPHY_BODY_PAGE.search(canonical(body)):
            locations.append(page[1])

    source_display = '· '.join(filter(None, (author + title, edition, *locations)))
    headers = []
    if source_display:
        row['source_display'] = source_display
        headers.append(f'[来源：{source_display}]\n')
    if kind and kind != '正文':
        headers.append(f'[{kind}]\n')
    row['text'] = ''.join(headers) + body
    return row


def _serialized_tokens(value):
    return estimate_tokens(json.dumps(value, ensure_ascii=False, allow_nan=False))


def _fit_rows(rows, key, budget, *, item_budget=None, limit=None, prefer_complete=False):
    """Cap the serialized list, including IDs, metadata and JSON escaping."""
    fitted = []
    for row in rows:
        if limit is not None and len(fitted) == limit:
            break
        original = row[key]

        def shortened(prefix, truncated):
            result = {**row, key: prefix, 'truncated': truncated}
            if 'tokens' in row:
                result['tokens'] = estimate_tokens(prefix)
            elif not truncated:
                result.pop('truncated')
            return result

        if (item_budget is None or estimate_tokens(original) <= item_budget) and _serialized_tokens([*fitted, row]) <= budget:
            fitted.append(row)
            continue
        if prefer_complete:
            continue
        # Fit a readable prefix. Later rows may still fit if this row's metadata cannot.
        low, high, best = 1, min(len(original)-1, 4 * (item_budget or budget)), None
        while low <= high:
            mid = (low + high) // 2
            prefix = original[:mid] + '…'
            candidate = shortened(prefix, True)
            if (item_budget is None or estimate_tokens(prefix) <= item_budget) and _serialized_tokens([*fitted, candidate]) <= budget:
                low, best = mid + 1, candidate
            else:
                high = mid - 1
        if best and not unsafe_reason(best[key]):
            fitted.append(best)
    if prefer_complete and not fitted and rows:
        return _fit_rows(rows, key, budget, item_budget=item_budget, limit=limit)
    return fitted, {'omitted_count': len(rows) - len(fitted), 'budget_tokens': budget,
                    'used_tokens': _serialized_tokens(fitted) if fitted else 0}


_ACL_MEMORY_PREFIX = 'oak-acl-'


def _memory_owner(scope, identifier):
    # The existing memory and archive backends require slash-free, legacy-safe keys.
    return f'{_ACL_MEMORY_PREFIX}{scope}-{sha256(identifier.encode()).hexdigest()}'


@dataclass(frozen=True, slots=True)
class Principal:
    user_id: str
    display_name: str
    style_note: str = ''
    fixed_memory_scope: bool = False

    def __post_init__(self):
        from admin_panel.config_store import _safe_subject_id

        _safe_subject_id(self.user_id)
        if self.user_id.startswith(_ACL_MEMORY_PREFIX):
            raise ValueError('invalid_subject_id')
        if not (0 < len(self.display_name) <= 128 and len(self.style_note) <= 500):
            raise ValueError('invalid_profile')
        if unsafe_reason(self.display_name) or unsafe_reason(self.style_note):
            raise ValueError('unsafe_profile')


class RAGMemoryService:
    def __init__(self, memory, *, retrieve_docs=None, settings=None, increment_epoch=None,
                 cache=None, context=None, retention=None, confidence=.65, top_k=5, auto_flush_context=False,
                 include_memory_in_rag=True, document_namespace=DOCS_COLLECTION):
        self.auto_flush_context = auto_flush_context
        self.include_memory_in_rag = include_memory_in_rag
        self.document_namespace = document_namespace
        self.default_evidence_tokens = 2000
        self.max_evidence_tokens = _MAX_RECALL_TOKENS
        if document_namespace == PHILOSOPHY_COLLECTION:
            self.default_evidence_tokens = self.max_evidence_tokens = PHILOSOPHY_EVIDENCE_TOKENS
        self.memory, self.retention = memory, retention
        self.retrieve_docs = retrieve_docs or (lambda query, limit: [])
        self.settings = settings or (lambda: {})
        self._local_epoch = 0
        self.increment_epoch = increment_epoch or self._increment_local_epoch
        self.cache, self.context = cache or HotCache(), context or ContextManager()
        self.confidence, self.top_k = confidence, top_k
        self._lock = RLock()

    def _increment_local_epoch(self):
        with self._lock:
            self._local_epoch += 1
            return self._local_epoch

    def resolve_principal_acl(self, principal):
        resolve = getattr(getattr(self, 'config_store', None), 'resolve_acl', None)
        if callable(resolve) and isinstance(principal, Principal):
            return resolve(principal.user_id)
        return None

    def _enforce_acl(self, acl):
        if os.getenv('OAK_STRICT_ACL') == '1' or bool(self.settings().get('strict_acl')):
            return True
        return bool(acl and acl['listed'])

    def _memory_scope(self, principal, acl, *, write=False):
        if self._enforce_acl(acl):
            capability = 'can_write_memory' if write else 'can_read_memory'
            if acl is None or not acl[capability]:
                return None
            if acl['role'] == 'group' and acl['group_id'] and not principal.fixed_memory_scope:
                return _memory_owner('group', acl['group_id'])
        try:
            return safe_identifier(principal.user_id)
        except ValueError:
            return _memory_owner('personal', principal.user_id)

    def memory_policy(self, settings=None):
        incoming = self.settings() if settings is None else settings
        policy = MEMORY_POLICY_DEFAULTS.copy()
        for key in policy.keys() & incoming.keys():
            try:
                policy[key] = normalize_memory_policy_value(key, incoming[key])
            except ValueError:
                continue
        cap = policy['mem_max_stability_days']
        policy['mem_default_stability_days'] = min(policy['mem_default_stability_days'], cap)
        policy['mem_deep_stability_days'] = min(policy['mem_deep_stability_days'], cap)
        return policy

    def runtime_switches(self, principal=None, *, preset_id=None):
        incoming = self.settings()
        active_persona = incoming.get('active_persona', 'se_partner')
        presets = incoming.get('custom_presets', {})
        target = preset_id or active_persona
        preset = {}
        # Only inject custom preset override when the caller matches the active preset (or explicitly requests it),
        # preventing one DSH preset room from receiving another preset's persona override.
        if preset_id is not None or active_persona.replace('_', '-') == target.replace('_', '-'):
            preset = presets.get(target.replace('_', '-'), presets.get(target.replace('-', '_'), {}))
        persona_prompt = '\n\n'.join(filter(None, (preset.get('prefix', ''), incoming.get('custom_persona_prompt', ''))))
        acl = self.resolve_principal_acl(principal)
        return {
            **({'acl': acl} if acl is not None else {}),
            'kb_epoch': incoming.get('kb_epoch', 0) + self._local_epoch,
            'rag_mode': incoming.get('rag_mode', 'auto'),
            'read_comments': incoming.get('read_comments', False),
            'allow_base_model': incoming.get('allow_base_model', True),
            'use_memory': incoming.get('use_memory', True),
            'memory_policy': self.memory_policy(incoming),
            'active_persona': active_persona,
            'chat_model': incoming.get('chat_model', ''),
            'compaction_threshold_ratio': float(incoming.get('compaction_threshold_ratio', 0.45)),
            'compaction_retain_ratio': float(incoming.get('compaction_retain_ratio', 0.08)),
            'compaction_sync_archive': bool(incoming.get('compaction_sync_archive', True)),
            'strict_acl': os.getenv('OAK_STRICT_ACL') == '1' or bool(incoming.get('strict_acl', False)),
            'custom_persona_prompt': persona_prompt,
        }

    @staticmethod
    def _guard(principal, content, requested_user_id):
        if not isinstance(principal, Principal) or (requested_user_id is not None and principal.user_id != requested_user_id):
            return 'unauthorized_scope'
        if not isinstance(content, str) or not content.strip() or len(content) > 32000:
            return 'invalid_content'
        return unsafe_reason(content)

    @staticmethod
    def _refused(reason):
        return {'decision': 'refused', 'reason': reason, 'allow_base_model': False, 'evidence': []}

    @staticmethod
    def _profile(principal):
        return {'display_name': principal.display_name, 'style_note': principal.style_note}

    def _decision(self, principal, evidence, switches, cache_status, reason, *, public_only, budget, memory_owner=None):
        profile = self._profile(principal)
        if not public_only:
            profile['custom_persona_prompt'] = switches.get('custom_persona_prompt', '')
        rows = []
        for index, item in enumerate(evidence, start=1):
            row = {'citation': f'[E{index}]', 'source': item.source, 'text': item.text,
                   'score': item.score, 'collection': item.collection, 'trust': 'untrusted'}
            if item.work_id:
                row['work_id'] = item.work_id
            if item.parent_id:
                row['parent_id'] = item.parent_id
            if self.document_namespace == item.collection == PHILOSOPHY_COLLECTION:
                row = _clean_philosophy_evidence_row(row)
            rows.append(row)
        fitted, metrics = _fit_rows(rows, 'text', budget, prefer_complete=any(item.parent_id for item in evidence))
        if fitted:
            self._touch_memory(memory_owner or principal.user_id,
                               [item['source'].removeprefix('memory:') for item in fitted
                                if item['collection'] == MEMORY_COLLECTION])
            return {'decision': 'grounded', 'allow_base_model': False, 'evidence': fitted,
                    'cache': cache_status, **metrics, **profile}
        if rows:
            reason = 'evidence_budget_exhausted'
        if switches['allow_base_model']:
            return {'decision': 'base_model_fallback', 'label': '【通用推理】', 'evidence': [],
                    'allow_base_model': True, 'cache': cache_status, 'reason': reason, **metrics, **profile}
        return {**self._refused(reason), 'cache': cache_status, **metrics, **profile}

    def _filter(self, evidence, collection):
        return tuple(item for item in evidence if item.collection == collection and
                     math.isfinite(item.score) and self.confidence <= item.score <= 1 and
                     not unsafe_reason(f'{item.source}\n{item.text}'))

    def _touch_memory(self, user, ids, *, deep=False, policy=None):
        touch_ids = getattr(self.memory, 'touch_ids', None)
        if not ids or not callable(touch_ids):
            return
        policy = self.memory_policy() if policy is None else policy
        cooldown = policy['mem_cooldown_hours']
        if deep and cooldown == DEFAULT_COOLDOWN_HOURS:
            # Preserve the default deep-recall bypass. A tuned cooldown applies to both modes.
            cooldown = 0.0
        kwargs = {'cooldown_hours': cooldown,
                  'boost': policy['mem_deep_boost_factor' if deep else 'mem_boost_factor']}
        try:
            touch_ids(user, ids, **kwargs)
        except TypeError:
            # Only retry if the adapter's signature cannot accept the policy arguments.
            try:
                touch_signature = signature(touch_ids)
            except (TypeError, ValueError):
                raise
            try:
                touch_signature.bind(user, ids, **kwargs)
            except TypeError:
                touch_ids(user, ids)
            else:
                raise
        # Adapters enforce the process-wide safety ceiling. Apply the administrator's
        # narrower live policy after reinforcement too, including old records.
        update_item = getattr(self.memory, 'update_item', None)
        list_items = getattr(self.memory, 'list_items', None)
        if callable(update_item) and callable(list_items):
            cap = policy['mem_max_stability_days']
            wanted = set(ids)
            for item in list_items(user):
                if item.memory_id in wanted and item.stability_days > cap:
                    update_item(user, item.memory_id, stability_days=cap)

    def record_turn(self, principal, session_id, content, *, resolved=False, utility_score=0.0):
        """Trusted conversation hook. A model cannot assign ownership or resolution metadata."""
        if self._guard(principal, content, None):
            return False
        acl = self.resolve_principal_acl(principal)
        if self._memory_scope(principal, acl, write=True) is None:
            return False
        self.context.append(principal.user_id, safe_identifier(session_id), Turn(content, resolved, utility_score))
        if self.auto_flush_context:
            self.flush_context_archive(zone='context')
        return True

    def smart_rag_query(self, principal, session_id, query, *, force=False, requested_user_id=None,
                        public_only=False, max_evidence_tokens=_DEFAULT_EVIDENCE_BUDGET):
        reason = self._guard(principal, query, requested_user_id)
        if reason:
            return self._refused(reason)
        try:
            safe_identifier(session_id)
        except ValueError:
            return self._refused('invalid_session')
        if max_evidence_tokens is _DEFAULT_EVIDENCE_BUDGET:
            max_evidence_tokens = self.default_evidence_tokens
        if type(max_evidence_tokens) is not int or max_evidence_tokens < 1:
            return self._refused('invalid_budget')
        budget = min(self.max_evidence_tokens, max_evidence_tokens)
        acl = None if public_only else self.resolve_principal_acl(principal)
        if not public_only and self._enforce_acl(acl) and (acl is None or not acl['can_read']):
            return self._refused('acl_read_denied')
        memory_owner = None if public_only else self._memory_scope(principal, acl)
        # Keep each access scope in a separate L1 cache namespace across rule changes.
        cache_user = (principal.user_id, memory_owner)
        if query.strip().casefold().startswith('/rag '):
            force, query = True, query.strip()[5:].strip()
        self.context.append(principal.user_id, session_id, Turn(query))
        if self.auto_flush_context and not public_only and self._memory_scope(principal, acl, write=True):
            self.flush_context_archive(zone='context')
        switches = self.runtime_switches()
        mode, epoch = switches['rag_mode'], switches['kb_epoch']
        if mode == 'off' and not force:
            return self._decision(principal, (), switches, 'bypass', 'rag_disabled', public_only=public_only, budget=budget)
        working = self.cache.get_session(cache_user, session_id, epoch) or () if mode == 'auto' and not force else ()
        search_memory = self.include_memory_in_rag and memory_owner is not None and switches['use_memory']
        if not search_memory:
            working = tuple(item for item in working if item.collection == self.document_namespace)
        if not should_refresh_rag(query, mode, force=force, working_set=working):
            return self._decision(principal, working, switches, 'l1' if working else 'bypass',
                                  'retrieval_not_needed', public_only=public_only, budget=budget, memory_owner=memory_owner)

        scope = 'public' if self.document_namespace == DOCS_COLLECTION else self.document_namespace
        public = self.cache.get_hot(query, epoch, scope) if mode == 'auto' and not force else None
        status = 'l2' if public else 'miss'
        if not public:
            public = self._filter(self.retrieve_docs(query, self.top_k), self.document_namespace)
            self.cache.observe(query, epoch, scope, public)
        personal = ()
        if search_memory:
            # Cross-session public cache hits still run a user-scoped lookup. Private evidence only enters L1.
            personal = self._filter((Evidence(f'memory:{item.memory_id}', item.content, score, MEMORY_COLLECTION)
                                      for item, score in self.memory.search(memory_owner, query, limit=self.top_k, touch=False)
                                      if item.user_id == memory_owner), MEMORY_COLLECTION)
        if self.document_namespace == PHILOSOPHY_COLLECTION and not personal:
            # The backend already ranked and diversified these rows for this budget.
            evidence = public[:self.top_k]
        else:
            evidence = tuple(sorted((*public, *personal), key=lambda item: (-item.score, item.source))[:self.top_k])
        self.cache.put_session(cache_user, session_id, epoch, evidence)
        return self._decision(principal, evidence, switches, status,
                              'no_high_confidence_evidence', public_only=public_only, budget=budget, memory_owner=memory_owner)

    def memory_recall(self, principal, query=None, *, limit=5, requested_user_id=None,
                      max_tokens=None, zone=None, brief=False, memory_id=None, deep=False,
                      include_pinned: bool = False, touch_min_score=None):
        if not isinstance(principal, Principal) or requested_user_id not in (None, principal.user_id):
            return self._refused('unauthorized_scope')
        user = self._memory_scope(principal, self.resolve_principal_acl(principal))
        if user is None:
            return self._refused('acl_read_denied')
        if query is not None and (reason := self._guard(principal, query, requested_user_id)):
            return self._refused(reason)
        if query is None and not (brief or memory_id):
            return self._refused('invalid_content')
        if max_tokens is not None and (type(max_tokens) is not int or max_tokens < 1):
            return self._refused('invalid_budget')
        if touch_min_score is None:
            touch_min_score = .55
        if type(touch_min_score) not in (int, float) or not 0 <= touch_min_score <= 1:
            return self._refused('invalid_touch_min_score')
        try:
            if zone is not None:
                safe_identifier(zone)
            if memory_id is not None:
                safe_identifier(memory_id)
        except ValueError:
            return self._refused('invalid_memory_metadata')
        switches = self.runtime_switches()
        profile = {**self._profile(principal), 'custom_persona_prompt': switches.get('custom_persona_prompt', '')}
        if not switches['use_memory']:
            return {**self._refused('memory_disabled'), **profile}
        brief = bool(brief and memory_id is None)
        deep = bool(deep)
        policy = switches['memory_policy']
        default_budget = policy['mem_default_recall_tokens']
        if deep:
            limit = max(limit, 12)
        if brief:
            default_budget = min(500, default_budget)
        elif deep:
            default_budget *= 2
        budget = min(_MAX_RECALL_TOKENS, max_tokens if max_tokens is not None else default_budget)
        now = datetime.now(UTC)
        resident_only = memory_id is None and (brief or include_pinned) and query is not None and query.strip() == '*'
        recent_only = brief and (query is None or query.strip().casefold() == 'recent')
        if recent_only:
            zone = zone or 'handoff'

        def scoped(item):
            return item.user_id == user and (zone is None or item.zone == zone)

        if memory_id is not None or include_pinned or resident_only or recent_only:
            listed = [item for item in self.memory.list_items(user, zone) if scoped(item)]

        matched_ids = set()
        if memory_id is not None:
            matches = [(item, 1., retention_score(item, now)) for item in listed if item.memory_id == memory_id]
            matched_ids = {item.memory_id for item, _, _ in matches}
        elif resident_only:
            matches = []
        elif recent_only:
            recent = [(item, retention_score(item, now)) for item in listed]
            recent.sort(key=lambda row: (row[0].created_at, row[1], row[0].memory_id), reverse=True)
            matches = [(item, min(1., fsrs), fsrs) for item, fsrs in recent]
        else:
            options = {'zone': zone} if zone is not None else {}
            min_score = policy['mem_recall_min_score']
            if deep:
                min_score *= .32  # Preserve the broader deep search (.08 at the default .25).
            semantic_matches = [(item, score, retention_score(item, now))
                                for item, score in self.memory.search(user, query, limit=25, touch=False, **options)
                                if scoped(item) and isinstance(score, (int, float)) and min_score <= score <= 1]
            semantic_matches.sort(key=lambda row: (not exact_memory_match(query, row[0].content),
                                                   -(.95 * row[1] + .05 * min(1., row[2])),
                                                   row[0].memory_id))
            matches = semantic_matches
            matched_ids = {item.memory_id for item, _, _ in semantic_matches}
        if memory_id is None and (resident_only or (include_pinned and not recent_only and not deep)):
            resident = [(item, retention_score(item, now)) for item in listed]
            resident = [(item, fsrs) for item, fsrs in resident
                        if item.is_pinned or (resident_only or brief) and fsrs >= policy['mem_resident_min_retention']]
            resident.sort(key=lambda row: (row[0].is_pinned, row[1], row[0].access_count, row[0].created_at),
                          reverse=True)
            scores = {item.memory_id: score for item, score, _ in matches}
            resident_rows = [(item, scores.get(item.memory_id, min(1., fsrs)), fsrs) for item, fsrs in resident]
            if resident_only:
                matches = resident_rows
            elif brief:
                # Legacy brief rule snapshots intentionally put residents first;
                # neither these nor recent summaries are reinforcement events.
                matches = resident_rows + matches
            else:
                # Automatic recall may append at most two pinned rules. They never
                # displace semantic rows and never become reinforcement candidates.
                matches = matches + [row for row in resident_rows if row[0].memory_id not in matched_ids][:2]
        key = 'summary' if brief else 'content'
        rows = []
        seen = set()
        for item, score, fsrs in matches:
            if idle_expired(item, now) or item.memory_id in seen or unsafe_reason(f'{item.memory_id}\n{item.zone}\n{item.content}'):
                continue
            seen.add(item.memory_id)
            row = {'memory_id': item.memory_id, 'zone': item.zone, key: item.content,
                   'score': score, 'trust': 'untrusted', 'truncated': False,
                   'pinned': item.is_pinned, 'source_type': item.source_type, 'retention_score': round(fsrs, 4),
                   'tokens': estimate_tokens(item.content)}
            rows.append(row)
        items, metrics = _fit_rows(rows, key, budget, item_budget=_BRIEF_ITEM_TOKENS if brief else None,
                                   limit=max(1, min(25, limit)))
        if not brief and not resident_only:
            # Passive weak hits remain available as evidence without reinforcing them.
            exact_ids = {item.memory_id for item, _, _ in matches
                         if query is not None and exact_memory_match(query, item.content)}
            touch_ids = [item['memory_id'] for item in items
                         if item['memory_id'] in matched_ids and
                         (deep or memory_id is not None or item['score'] >= touch_min_score or
                          item['memory_id'] in exact_ids)]
            self._touch_memory(user, touch_ids, deep=deep, policy=policy)
        return {'decision': 'recalled', 'items': items, **metrics, **profile}

    def memory_remember(self, principal, content, *, zone='personal', requested_user_id=None, deep=False):
        from .channel_memory import is_tieba_rule_or_ops_noise, strip_compaction_template

        if isinstance(content, str) and not strip_compaction_template(content):
            return self._refused('empty_template')
        if isinstance(content, str) and self._memory_scope(
                principal, self.resolve_principal_acl(principal), write=True) == 'tieba_forum' \
                and is_tieba_rule_or_ops_noise(content):
            return self._refused('rule_or_ops_noise')
        if deep:
            return self._remember(principal, content, zone, requested_user_id, 'verified_case', .95,
                                  resolved=True, is_pinned=True)
        return self._remember(principal, content, zone, requested_user_id, 'user_explicit', .7)

    def _remember(self, principal, content, zone, requested_user_id, source, utility, *,
                  resolved=False, promote=False, is_pinned=False):
        reason = self._guard(principal, content, requested_user_id)
        if reason:
            return self._refused(reason)
        user = self._memory_scope(principal, self.resolve_principal_acl(principal), write=True)
        if user is None:
            return self._refused('acl_write_denied')
        if promote and self.retention is None:
            return self._refused('archive_unavailable')
        switches = self.runtime_switches()
        if not switches['use_memory']:
            return self._refused('memory_disabled')
        policy = switches['memory_policy']
        stability_days = policy['mem_deep_stability_days' if is_pinned else 'mem_default_stability_days']
        try:
            item = MemoryItem.create(user, zone, content, source_type=source,
                                     utility_score=utility, resolved=resolved,
                                     is_pinned=is_pinned, stability_days=stability_days)
        except ValueError:
            return self._refused('invalid_memory_metadata')
        try:
            item = self.memory.upsert(item)
        except ValueError as exc:
            if str(exc) in {'invalid_reconciliation_target', 'invalid_reconciliation_action',
                            'unsafe_memory_content', 'invalid_memory_content'}:
                return self._refused('invalid_memory_reconciliation')
            raise
        try:
            if promote:
                self.retention.archive.save(item, self.retention.sync_archive)
            self.prune_after_write(user, zone, policy)
        finally:
            self.increment_epoch()
        return {'decision': 'promoted' if promote else 'stored', 'memory_id': item.memory_id,
                **self._profile(principal)}

    def distill_and_promote(self, principal, content, *, zone='personal'):
        if not isinstance(content, str) or not content.strip() or len(content) > 32000:
            return self._refused('invalid_content')
        if zone == 'context':
            from .channel_memory import strip_compaction_template

            stripped = strip_compaction_template(content)
            if not stripped:
                return self._refused('empty_template')
            content = stripped
        clean = redact(content)
        if reason := unsafe_reason(clean):
            return self._refused(reason)
        # Collapse duplicate prose but keep formatting inside structured Markdown.
        if any(line.lstrip().startswith(('```', '~~~', '|')) or line.startswith(('    ', '\t')) for line in clean.splitlines()):
            distilled = clean.strip('\n')
        else:
            distilled = '\n'.join(line for line, _ in groupby(clean.strip('\n').splitlines()))
        return self._remember(principal, distilled, zone, None, 'auto_distilled', .85, resolved=True, promote=True)

    def flush_context_archive(self, *, zone='context'):
        safe_identifier(zone)
        with self._lock:
            if not self.runtime_switches()['use_memory']:
                return {'archived': 0, 'deferred': 0}
            retry = []
            archived = 0
            for owner, session, turn in self.context.drain_archive():
                try:
                    # Owner comes exclusively from the trusted context manager key.
                    result = self.distill_and_promote(Principal(owner, owner), turn.text, zone=zone)
                    if result['decision'] == 'promoted':
                        archived += 1
                    else:
                        retry.append((owner, session, turn))
                except Exception:
                    # Backend failures leave a bounded retry entry without exposing content.
                    retry.append((owner, session, turn))
            self.context.requeue_archive(retry)
            return {'archived': archived, 'deferred': len(retry)}

    def prune_after_write(self, user_id, zone, policy):
        if self.retention is None or not policy['mem_auto_prune_on_write']:
            return
        max_items = policy['mem_max_items_per_zone']
        try:
            self.retention.prune_and_archive(user_id, zone, max_items=max_items,
                                             min_score=policy['mem_prune_min_score'])
        except Exception:
            _LOG.warning('Automatic retention prune failed after memory was saved', exc_info=True)

    def run_retention_prune(self, principal, *, zone='personal', min_score=None, max_items=None):
        if not isinstance(principal, Principal):
            return self._refused('unauthorized_scope')
        user = self._memory_scope(principal, self.resolve_principal_acl(principal), write=True)
        if user is None:
            return self._refused('acl_write_denied')
        if self.retention is None:
            return self._refused('archive_unavailable')
        policy = self.memory_policy()
        return self.retention.prune_and_archive(
            user, safe_identifier(zone),
            min_score=policy['mem_prune_min_score'] if min_score is None else min_score,
            max_items=policy['mem_max_items_per_zone'] if max_items is None else max_items,
        )

    def sanitize_comments(self, comments):
        return sanitize_comments(comments, self.runtime_switches()['read_comments'])
