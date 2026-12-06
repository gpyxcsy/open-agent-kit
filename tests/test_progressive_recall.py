import json
import tempfile
import unittest
from datetime import UTC, datetime, timedelta

from mcp_hub.context_cache import ContextManager, Evidence, estimate_tokens
from mcp_hub.mcp_server import MCPServer
from mcp_hub.mem0_adapter import SQLiteMemoryAdapter
from mcp_hub.rag_mem_service import Principal, RAGMemoryService
from mcp_hub.retention import Archive, MemoryItem, MemoryRetentionEngine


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
        for query in (None, 'recent', '*'):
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
        self.assertIn('error', call('memory_recall', {'query': 'recent', 'max_tokens': 4001}))
        self.assertIn('result', call('smart_rag_query', {'query': 'Redis', 'session_id': 'x', 'max_evidence_tokens': 75}))

    def test_deep_remember_and_deep_recall_boost_retention_and_budget(self):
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
