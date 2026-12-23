import json
import tempfile
import unittest
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

from mcp_hub.context_cache import ContextManager, Evidence, estimate_tokens
from mcp_hub.mcp_server import MCPServer
from mcp_hub.mem0_adapter import Mem0Adapter, SQLiteMemoryAdapter
from mcp_hub.rag_mem_service import Principal, RAGMemoryService
from mcp_hub.retention import Archive, MemoryItem, MemoryRetentionEngine, retention_score


class ProgressiveRecallTests(unittest.TestCase):
    def setUp(self):
        self.memory = SQLiteMemoryAdapter(':memory:')
        self.addCleanup(self.memory.close)
        self.alice = Principal('alice', 'Alice')
        self.bob = Principal('bob', 'Bob')
        self.service = RAGMemoryService(self.memory)
        self.old = datetime.now(UTC) - timedelta(days=2)

    def store(self, content, zone='handoff', user='alice'):
        return self.memory.upsert(MemoryItem.create(user, zone, content, now=self.old, utility_score=.8))

    def test_recent_brief_does_not_touch_but_id_expansion_does(self):
        saved = self.store('Redis handoff\n' + '确认故障恢复与回归验证。' * 80)
        personal = self.store('Redis preferred format', zone='personal')
        self.store('Redis foreign handoff', user='bob')
        for query in (None, 'recent'):
            result = self.service.memory_recall(self.alice, query, brief=True)
            row, = result['items']
            self.assertEqual((row['memory_id'], row['zone']), (saved.memory_id, 'handoff'))
            self.assertTrue(row['truncated'])
            self.assertEqual(row['tokens'], estimate_tokens(row['summary']))
            self.assertEqual(result['budget_tokens'], 500)
            self.assertLessEqual(estimate_tokens(json.dumps(result['items'], ensure_ascii=False)), 500)
        self.assertCountEqual(self.memory.list_items('alice'), [saved, personal])
        result = self.service.memory_recall(self.bob, memory_id=saved.memory_id)
        self.assertEqual(result['items'], [])
        result = self.service.memory_recall(self.alice, memory_id=saved.memory_id)
        self.assertEqual(result['items'][0]['content'], saved.content)
        self.assertEqual(self.memory.list_items('alice', 'handoff')[0].access_count, 1)

    def test_full_budget_truncates_top_match_and_does_not_touch_omissions(self):
        high = self.store('Redis quorum healthy\n' + '恢复验证。' * 220)
        other = self.store('Redis backups recovery')
        noise = self.store('Redis noisy overlap')
        self.memory.search = lambda *args, **kwargs: [(noise, .01), (other, .90), (high, .95)]
        result = self.service.memory_recall(self.alice, 'Redis', max_tokens=100, zone='handoff')
        row, = result['items']
        self.assertEqual(row['memory_id'], high.memory_id)
        self.assertTrue(row['truncated'])
        self.assertEqual(result['omitted_count'], 1)
        self.assertLessEqual(estimate_tokens(json.dumps(result['items'], ensure_ascii=False)), 100)
        counts = {item.memory_id: item.access_count for item in self.memory.list_items('alice')}
        self.assertEqual(counts, {high.memory_id: 1, other.memory_id: 0, noise.memory_id: 0})
        self.assertEqual(self.service.memory_recall(self.alice, 'Redis', max_tokens=50000)['budget_tokens'], 4000)

    def test_pinned_first_uses_retention_then_access_count_and_creation_time(self):
        now = datetime.now(UTC)
        def pinned(content, *, age=0, count=0, utility=.6, zone='group', user='alice'):
            item = MemoryItem.create(user, zone, content, now=now - timedelta(days=age),
                                     is_pinned=True, source_type='verified_case', utility_score=utility)
            return self.memory.upsert(replace(item, last_accessed_at=now, access_count=count), reconcile=False)

        ordinary = self.store('Steel production records', zone='group')
        strong = pinned('Routine minutes follow the archive template', count=2, utility=1.)
        reinforced = pinned('Use the shared calendar for events', count=1)
        new = pinned('Keep weekly meetings short')
        old = pinned('Take turns to speak', age=1)
        pinned('Other zone rule', zone='personal')
        pinned('Another owner rule', user='bob')
        noise = self.store('Unusable context', zone='group')
        self.memory.search = lambda *_args, **_kwargs: [(ordinary, .9), (noise, .2), (old, .3)]
        result = self.service.memory_recall(self.alice, 'Steel production', zone='group', brief=True,
                                            include_pinned=True, max_tokens=1000)
        self.assertEqual([row['memory_id'] for row in result['items']],
                         [strong.memory_id, reinforced.memory_id, new.memory_id, old.memory_id, ordinary.memory_id])
        self.assertTrue(all(row['pinned'] and row['source_type'] == 'verified_case' for row in result['items'][:-1]))
        self.assertEqual(result['items'][-1]['retention_score'], round(retention_score(ordinary, now), 4))
        self.assertEqual(result['items'][-2]['score'], .3)

    def test_resident_wildcard_skips_vector_search_and_does_not_reinforce(self):
        pinned = self.memory.upsert(MemoryItem.create('alice', 'group', 'Use public minutes', is_pinned=True))
        high = self.memory.upsert(MemoryItem.create('alice', 'group', 'The schedule is weekly',
                                                     source_type='verified_case', utility_score=1.))
        low = self.store('Low retention note', zone='group')
        self.store('Other user note', zone='group', user='bob')
        with patch.object(self.memory, 'search', side_effect=AssertionError('Wildcard must avoid vector search')):
            for options, field in (({'brief': True}, 'summary'), ({'include_pinned': True}, 'content')):
                result = self.service.memory_recall(self.alice, '*', zone='group', **options)
                self.assertEqual([row[field] for row in result['items']], [pinned.content, high.content])
        self.assertCountEqual(self.memory.list_items('alice', 'group'), [pinned, high, low])
        with patch.object(self.memory, 'search', return_value=[]):
            result = self.service.memory_recall(self.alice, 'Unrelated question', zone='group', brief=True,
                                                include_pinned=True)
            self.assertEqual([row['summary'] for row in result['items']], [pinned.content, high.content])

    def test_semantic_ranking_is_relevance_dominated_after_vector_filter(self):
        def stored(content, source_type, pinned=False):
            return self.memory.upsert(MemoryItem.create('alice', 'group', content, now=self.old,
                                                         source_type=source_type, utility_score=1., is_pinned=pinned))

        high_vector = stored('Vector focus', 'auto_distilled')
        high_retention = stored('Retention focus', 'verified_case')
        high_pin = stored('Pinned focus', 'verified_case', True)
        noise = stored('Unrelated pinned', 'verified_case', True)
        invalid = stored('Invalid similarity', 'verified_case')
        self.memory.search = lambda *_args, **_kwargs: [
            (high_vector, .85), (high_retention, .7), (high_pin, .6), (noise, .249), (invalid, 1.01),
        ]
        result = self.service.memory_recall(self.alice, 'focus', zone='group', brief=True)
        self.assertEqual([row['memory_id'] for row in result['items']],
                         [high_vector.memory_id, high_retention.memory_id, high_pin.memory_id])
        self.assertEqual([row['pinned'] for row in result['items']], [False, False, True])
        self.assertEqual([row['score'] for row in result['items']], [.85, .7, .6])

    def test_weak_hits_return_without_reinforcement_and_explicit_modes_touch(self):
        self.service.settings = lambda: {'mem_cooldown_hours': 0.}
        weak = self.store('A marginally related record')
        strong = self.store('A strongly related record')
        literal = self.store('Exact marker UID3976028 in a long record')
        self.memory.search = lambda *_args, **_kwargs: [(weak, .30), (strong, .55), (literal, .30)]
        result = self.service.memory_recall(self.alice, 'UID3976028', max_tokens=4000)
        self.assertEqual(len(result['items']), 3)
        after = {item.memory_id: item for item in self.memory.list_items('alice')}
        self.assertEqual(after[weak.memory_id], weak)
        self.assertEqual(after[strong.memory_id].access_count, 1)
        self.assertEqual(after[literal.memory_id].access_count, 1)
        self.service.memory_recall(self.alice, 'different query', deep=True, max_tokens=4000)
        after = {item.memory_id: item for item in self.memory.list_items('alice')}
        self.assertEqual(after[weak.memory_id].access_count, 1)
        self.service.memory_recall(self.alice, memory_id=weak.memory_id)
        after = {item.memory_id: item for item in self.memory.list_items('alice')}
        self.assertEqual(after[weak.memory_id].access_count, 2)

    def test_touch_threshold_override_validation_and_untruncated_exact_match(self):
        weak = self.store('prefix ' + 'long background ' * 200 + ' exact-marker')
        self.service.settings = lambda: {'mem_cooldown_hours': 0.}
        self.memory.search = lambda *_args, **_kwargs: [(weak, .30)]
        result = self.service.memory_recall(self.alice, 'exact-marker', max_tokens=100)
        self.assertTrue(result['items'][0]['truncated'])
        self.assertEqual(self.memory.list_items('alice')[0].access_count, 1)
        self.service.memory_recall(self.alice, 'unrelated', touch_min_score=.25, max_tokens=100)
        self.assertEqual(self.memory.list_items('alice')[0].access_count, 2)
        for threshold in (-.1, 1.1, True, '0.3', float('nan')):
            self.assertEqual(self.service.memory_recall(self.alice, 'query', touch_min_score=threshold)['reason'],
                             'invalid_touch_min_score')

    def test_fsrs_cannot_overturn_clear_semantic_advantage(self):
        high = self.store('High semantic affinity')
        low = self.store('Low semantic affinity')
        self.memory.search = lambda *_args, **_kwargs: [(low, .70), (high, .85)]
        with patch('mcp_hub.rag_mem_service.retention_score', side_effect=lambda item, _now: 0.01 if item == high else 5.):
            result = self.service.memory_recall(self.alice, 'unmatched phrase', brief=True)
        self.assertEqual([row['memory_id'] for row in result['items']], [high.memory_id, low.memory_id])

    def seed_recall_regression(self, *, hits=1):
        now = datetime.now(UTC)
        residents = []
        for index in range(18):
            item = MemoryItem.create('alice', 'group', f'Unrelated archived rule {index}',
                                     now=now - timedelta(days=14), source_type='verified_case',
                                     utility_score=1., stability_days=15., is_pinned=index % 2 == 0)
            item = self.memory.upsert(replace(item, access_count=11,
                                              last_accessed_at=now - timedelta(days=1)), reconcile=False)
            self.assertGreaterEqual(retention_score(item, now), .7)
            residents.append(item)
        matched = []
        for index in range(hits):
            item = MemoryItem.create('alice', 'group',
                                     f'[讨论结论] [2026-12-09 13:39] Worldsedit(3976028) topic {index}',
                                     now=now - timedelta(days=2), stability_days=5.)
            matched.append(self.memory.upsert(item, reconcile=False))
        return residents, matched

    def test_keyword_recall_beats_many_residents_and_only_reinforces_hits(self):
        residents, matched = self.seed_recall_regression(hits=14)
        self.service.settings = lambda: {'mem_cooldown_hours': 0.}
        for deep, limit in ((True, 12), (False, 5)):
            with self.subTest(deep=deep):
                before = {item.memory_id: item for item in self.memory.list_items('alice')}
                result = self.service.memory_recall(self.alice, '3976028', deep=deep, include_pinned=True,
                                                     zone='group', limit=limit, max_tokens=4000)
                ids = [row['memory_id'] for row in result['items']]
                self.assertEqual(len(ids), limit)
                self.assertTrue(set(ids) <= {item.memory_id for item in matched})
                after = {item.memory_id: item for item in self.memory.list_items('alice')}
                for item in residents:
                    self.assertEqual(after[item.memory_id], before[item.memory_id])
                for item in matched:
                    previous, current = before[item.memory_id], after[item.memory_id]
                    if item.memory_id in ids:
                        self.assertGreater(current.last_accessed_at, previous.last_accessed_at)
                        self.assertEqual(current.access_count, previous.access_count + 1)
                        boost = 2. if deep else 1.6
                        self.assertEqual(current.stability_days, min(30., previous.stability_days * boost))
                    else:
                        self.assertEqual(current, previous)

    def test_pinned_supplements_are_bounded_last_and_never_touched(self):
        residents, matched = self.seed_recall_regression()
        for deep in (False, True):
            before = {item.memory_id: item for item in self.memory.list_items('alice')}
            result = self.service.memory_recall(self.alice, '3976028', include_pinned=True,
                                                 deep=deep, zone='group', max_tokens=4000)
            self.assertEqual(result['items'][0]['memory_id'], matched[0].memory_id)
            supplements = result['items'][1:]
            self.assertEqual(len(supplements), 0 if deep else 2)
            self.assertTrue(all(row['pinned'] for row in supplements))
            after = {item.memory_id: item for item in self.memory.list_items('alice')}
            for item in residents:
                self.assertEqual(after[item.memory_id], before[item.memory_id])
        with patch.object(self.service, '_touch_memory') as touch:
            result = self.service.memory_recall(self.alice, 'Completely absent quux', include_pinned=True, zone='group')
            self.assertEqual(len(result['items']), 2)
            touch.assert_called_once()
            self.assertEqual(touch.call_args.args[1], [])
        self.assertEqual(self.service.memory_recall(self.alice, 'Completely absent quux', include_pinned=True,
                                                   deep=True, zone='group')['items'], [])

    def test_wildcard_recent_and_id_modes_remain_separate_with_include_pinned(self):
        residents, matched = self.seed_recall_regression()
        summary = self.store('Recent handoff summary')
        before = self.memory.list_items('alice')
        with patch.object(self.memory, 'search', side_effect=AssertionError('No semantic search')):
            wildcard = self.service.memory_recall(self.alice, '*', include_pinned=True, zone='group')
            self.assertTrue(wildcard['items'])
            self.assertTrue(all(row['memory_id'] in {item.memory_id for item in residents}
                                for row in wildcard['items']))
            recent = self.service.memory_recall(self.alice, 'recent', brief=True, include_pinned=True)
            self.assertEqual([row['memory_id'] for row in recent['items']], [summary.memory_id])
        self.assertEqual(self.memory.list_items('alice'), before)
        result = self.service.memory_recall(self.alice, memory_id=matched[0].memory_id,
                                             include_pinned=True, deep=True, zone='group')
        self.assertEqual([row['memory_id'] for row in result['items']], [matched[0].memory_id])
        after = {item.memory_id: item for item in self.memory.list_items('alice')}
        self.assertEqual(after[matched[0].memory_id].access_count, 1)
        self.assertEqual(after[matched[0].memory_id].stability_days, 10.)
        for item in residents:
            self.assertEqual(after[item.memory_id], item)

    def test_exact_ids_survive_long_summary_dilution_and_retention_blend(self):
        # The ID is beyond terms()'s 4096-char index window, and the shorter ID
        # must not match a fragment of a different account number.
        content = ('background ' * 450) + ' Worldsedit(3976028) [讨论结论]精确召回'
        hit = self.store(content, zone='group')
        self.store('Another account (139760280)', zone='group')
        for query in ('3976028', '精确召回'):
            rows = self.memory.search('alice', query, zone='group')
            self.assertEqual([item.memory_id for item, _ in rows], [hit.memory_id])
            self.assertGreaterEqual(rows[0][1], .25)
            for deep in (False, True):
                self.assertEqual(self.service.memory_recall(self.alice, query, zone='group', deep=deep)
                                 ['items'][0]['memory_id'], hit.memory_id)
        self.assertEqual(self.memory.search('alice', '397602', zone='group'), [])
        pinned = self.memory.upsert(MemoryItem.create('alice', 'group', 'Unrelated high vector rule',
                                                      is_pinned=True, source_type='verified_case', utility_score=1.))
        with patch.object(self.memory, 'search', return_value=[(pinned, 1.), (hit, .5)]):
            result = self.service.memory_recall(self.alice, '3976028', zone='group', limit=1)
            self.assertEqual(result['items'][0]['memory_id'], hit.memory_id)

    def test_mem0_hybrid_keeps_exact_id_when_vectors_and_reranker_bury_it(self):
        from unittest.mock import Mock
        remote = Mock()
        adapter = Mem0Adapter(':memory:', {}, client=remote, rerank=lambda _q, texts: [0.] * len(texts))
        self.addCleanup(adapter.close)
        hit = adapter.metadata.upsert(MemoryItem.create('alice', 'group',
            ('background ' * 450) + ' Worldsedit(3976028) conclusion'), reconcile=False)
        remote_rows = []
        for index in range(30):
            item = adapter.metadata.upsert(MemoryItem.create('alice', 'group', f'Unrelated vector {index}'),
                                           reconcile=False)
            remote_rows.append({'id': item.memory_id, 'metadata': {'owner': 'alice', 'zone': 'group',
                                'local_id': item.memory_id}, 'score': .99})
        remote.search.return_value = {'results': remote_rows}
        # Even a limit of one must retain the local ID; a failed vector backend
        # must provide the same exact recall using SQLite alone.
        for failure in (False, True):
            remote.search.side_effect = OSError('offline') if failure else None
            rows = adapter.search('alice', '3976028', zone='group', limit=1)
            self.assertEqual([item.memory_id for item, _ in rows], [hit.memory_id])
            self.assertGreaterEqual(rows[0][1], .25)
        remote.search.side_effect = None
        result = RAGMemoryService(adapter).memory_recall(self.alice, '3976028', zone='group', limit=1)
        self.assertEqual(result['items'][0]['memory_id'], hit.memory_id)

    def test_evidence_budget_reapplied_to_cached_items(self):
        calls = []
        def retrieve(query, limit):
            calls.append(query)
            return [Evidence('manual', 'Redis cluster ' + '已验证。' * 300, .99)]
        self.service.retrieve_docs = retrieve
        narrow = self.service.smart_rag_query(self.alice, 's1', 'Redis cluster', max_evidence_tokens=75)
        wide = self.service.smart_rag_query(self.alice, 's1', 'Redis cluster', max_evidence_tokens=2000)
        self.assertEqual(calls, ['Redis cluster'])
        self.assertEqual(wide['cache'], 'l1')
        self.assertLessEqual(estimate_tokens(json.dumps(narrow['evidence'], ensure_ascii=False)), 75)
        self.assertTrue(narrow['evidence'][0]['truncated'])
        self.assertGreater(len(wide['evidence'][0]['text']), len(narrow['evidence'][0]['text']))

    def test_schema_accepts_new_arguments_and_rejects_overflow(self):
        server = MCPServer(self.service, principal=self.alice)
        def call(name, arguments):
            return server.dispatch({'id': 1, 'jsonrpc': '2.0', 'method': 'tools/call',
                                    'params': {'name': name, 'arguments': arguments}})
        self.assertIn('result', call('memory_recall', {'brief': True, 'zone': 'handoff', 'max_tokens': 500}))
        self.assertIn('result', call('memory_recall', {'query': 'recent', 'deep': True}))
        self.assertIn('result', call('memory_remember', {'content': 'deep preference', 'deep': True}))
        resident = call('memory_recall', {'query': '*', 'include_pinned': True})
        self.assertTrue(resident['result']['structuredContent']['items'][0]['pinned'])
        self.assertIn('error', call('memory_recall', {'query': '*', 'include_pinned': 1}))
        self.assertIn('error', call('memory_recall', {'query': 'recent', 'max_tokens': 4001}))
        self.assertIn('result', call('smart_rag_query', {'query': 'Redis', 'session_id': 'x', 'max_evidence_tokens': 75}))

    def test_deep_remember_and_deep_recall_boost_retention_and_budget(self):
        self.service.settings = lambda: {'mem_max_stability_days': 365.0, 'mem_deep_stability_days': 90.0}
        stored = self.service.memory_remember(self.alice, 'Deep philosophy preference on materialism', deep=True)
        self.assertEqual(stored['decision'], 'stored')
        item, = self.memory.list_items('alice', 'personal')
        self.assertTrue(item.is_pinned)
        self.assertTrue(item.resolved)
        self.assertEqual(item.source_type, 'verified_case')
        self.assertEqual(item.stability_days, 90.0)
        self.assertGreaterEqual(item.utility_score, .95)

        for index in range(8):
            self.store(f'Deep note #{index}: materialism context detail', zone='personal')
        normal = self.service.memory_recall(self.alice, 'materialism', zone='personal')
        deep = self.service.memory_recall(self.alice, 'materialism', zone='personal', deep=True)
        self.assertEqual(normal['budget_tokens'], 1200)
        self.assertEqual(deep['budget_tokens'], 2400)
        self.assertGreater(len(deep['items']), len(normal['items']))
        refreshed = next(row for row in self.memory.list_items('alice', 'personal') if row.memory_id == item.memory_id)
        # Normal recall within 12h cooldown does not reinforce; deep recall bypasses cooldown with 2.0x boost.
        self.assertEqual(refreshed.access_count, 1)
        self.assertEqual(refreshed.stability_days, 180.0)

    def test_auto_flush_only_after_eviction_and_query_uses_new_epoch(self):
        with tempfile.TemporaryDirectory() as folder:
            context = ContextManager(max_turns=3, keep_recent=1)
            service = RAGMemoryService(self.memory, context=context, auto_flush_context=True,
                                       retention=MemoryRetentionEngine(self.memory, Archive(folder)))
            service.record_turn(self.alice, 's1', 'Verified Redis quorum recovery.', resolved=True)
            self.assertEqual(self.memory.list_items('alice'), [])
            result = service.smart_rag_query(self.alice, 's1', 'Verified Redis quorum recovery.')
            self.assertEqual(result['decision'], 'grounded')
            self.assertEqual(service.runtime_switches()['kb_epoch'], 1)
            self.assertTrue(self.memory.list_items('alice', 'context'))
            self.assertTrue(service.retention.archive.list_items('alice'))
            service.record_turn(self.bob, 's1', 'Verified storage fix', resolved=True)
            service.record_turn(self.bob, 's1', 'follow-up')
            self.assertEqual(service.runtime_switches()['kb_epoch'], 2)
            self.assertEqual(service.flush_context_archive(zone='context')['archived'], 0)
