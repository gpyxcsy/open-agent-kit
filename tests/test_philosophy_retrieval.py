import io
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

from mcp_hub.context_cache import Evidence, estimate_tokens
from mcp_hub.mcp_server import MCPServer
from mcp_hub.milvus_backend import MilvusBackend, PHILOSOPHY_COLLECTION
from mcp_hub.parent_store import ParentStore
from mcp_hub.rag_mem_service import Principal, RAGMemoryService
from pipelines import eval_philosophy


def mapping(child, parent, text, *, work='work', source='book.md', order=1):
    return {'chunk_id': child, 'parent_id': parent, 'parent_text': text, 'work_id': work,
            'source_path': source, 'block_order': order}


def hit(child, text, source, score=.95):
    return {'id': child, 'distance': score, 'entity': {'text': text, 'source': source}}


class ParentStoreTests(unittest.TestCase):
    def test_lifecycle_shared_parents_and_large_batch(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'Sub Dir' / 'parent_store.sqlite'
            store = ParentStore(path)
            store.upsert_mappings(mapping(f'c{i}', 'p', '长篇原典', order=i) for i in range(1100))
            read_only = ParentStore(path, read_only=True)
            resolved = read_only.resolve_parents([*(f'c{i}' for i in range(1100)), 'missing', 'c0'])
            self.assertEqual(len(resolved), 1100)
            self.assertEqual(resolved['c1099'], ('p', '长篇原典', 'work'))
            store.upsert_mappings([mapping('c0', 'q', '改入另一父块', work='another')])
            store.delete_chunks([*(f'c{i}' for i in range(1, 1100)), 'missing'])
            self.assertEqual(read_only.resolve_parents(['c0', 'c1']), {'c0': ('q', '改入另一父块', 'another')})
            with closing(sqlite3.connect(path)) as db:
                self.assertEqual(db.execute('PRAGMA journal_mode').fetchone(), ('wal',))
                self.assertEqual(db.execute('SELECT parent_id FROM parents').fetchall(), [('q',)])
            store.clear()
            self.assertEqual(read_only.resolve_parents(['c0']), {})

    def test_reads_legacy_tables_and_migrates_on_incremental_sync(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'parent_store.sqlite'
            with closing(sqlite3.connect(path)) as db, db:
                db.execute('CREATE TABLE parents (parent_id TEXT PRIMARY KEY, work_id TEXT, source_path TEXT, parent_text TEXT)')
                db.execute('CREATE TABLE chunks (chunk_id TEXT PRIMARY KEY, parent_id TEXT, block_order INTEGER, source_path TEXT)')
                db.execute("INSERT INTO parents VALUES ('old', 'work', 'book.md', '历史原文')")
                db.execute("INSERT INTO chunks VALUES ('legacy', 'old', 1, 'book.md')")
            store = ParentStore(path)
            self.assertEqual(store.resolve_parents(['legacy']), {'legacy': ('old', '历史原文', 'work')})
            store.sync([mapping('new', 'next', '新版原文')], ['legacy'])
            self.assertEqual(store.resolve_parents(['legacy', 'new']), {'new': ('next', '新版原文', 'work')})
            with closing(sqlite3.connect(path)) as db:
                self.assertEqual(db.execute('SELECT parent_id FROM parents').fetchall(), [('next',)])
                self.assertEqual(db.execute('SELECT chunk_id, parent_id FROM chunks').fetchall(), [('new', 'next')])
                self.assertEqual(db.execute('SELECT work_id, title, author, edition, block_type FROM parents').fetchall(),
                                 [('work', None, None, None, None)])

    def test_invalid_batch_leaves_no_partial_mappings(self):
        with tempfile.TemporaryDirectory() as directory:
            store = ParentStore(Path(directory) / 'parent_store.sqlite')
            with self.assertRaises(ValueError):
                store.upsert_mappings([mapping('valid', 'p', '原文'), mapping('broken', 'p', '')])
            self.assertEqual(store.resolve_parents(['valid', 'broken']), {})


class RetrievalTests(unittest.TestCase):
    def backend(self, hits, **kwargs):
        class Client:
            search = Mock(return_value=[hits])
        return MilvusBackend(Client(), lambda _: [[1.]], docs_collection=PHILOSOPHY_COLLECTION, **kwargs)

    def test_rerank_child_first_and_expand_highest_hit_for_shared_parent(self):
        with tempfile.TemporaryDirectory() as directory:
            rerank = Mock(return_value=[.72, .98, .86])
            backend = self.backend([hit('c1', '社会关系', 'A'), hit('c2', '人的本质', 'A'),
                                    hit('c3', '未回填的子块', 'B')], data_root=directory, rerank=rerank)
            path = Path(directory) / 'parent_store.sqlite'
            self.assertFalse(path.exists())
            store = ParentStore(path)  # Sidecar can arrive after backend startup.
            store.upsert_mappings([mapping('c1', 'p', '上下文完整版'), mapping('c2', 'p', '上下文完整版')])
            results = backend.retrieve_docs('问题', 5)
            self.assertEqual([(row.chunk_id, row.parent_id, row.text) for row in results],
                             [('c2', 'p', '上下文完整版'), ('c3', None, '未回填的子块')])
            rerank.assert_called_once_with('问题', ['社会关系', '人的本质', '未回填的子块'])
            self.assertEqual(results[0].score, .98)

    def test_cross_book_copy_prefix_and_normalized_shingle_overlap(self):
        prefix = '前缀' * 40
        near_copy = ''.join(chr(0x4e00 + index) for index in range(140))
        hits = [hit('copy-low', '[出处: 甲/书 | 第一章]\n[正文]\n\n人的本质。', 'A', .80),
                hit('copy-high', '[出处: 乙/书 | 第二章]\n[正文]\n\n人 的 本 质！', 'B', .98),
                hit('prefix-high', prefix + '完全不同的第一篇结尾', 'C', .97),
                hit('prefix-low', prefix + '乙' * 300, 'D', .85),
                hit('similar-high', near_copy, 'E', .94),
                hit('similar-low', '导言' + near_copy, 'F', .83)]
        results = self.backend(hits).retrieve_docs('问题', 5)
        self.assertEqual([row.chunk_id for row in results], ['copy-high', 'prefix-high', 'similar-high'])

    def test_work_and_source_caps_and_backfill(self):
        rows = [hit('a1', '劳动力的再生产', '卷一', .99), hit('a2', '货币转化为资本', '卷二', .98),
                hit('a3', '固定资本的周转', '卷三', .97), hit('a4', '土地所有权的形式', '卷二', .96),
                hit('b1', '社会意识的变化', '卷一', .95), hit('b2', '支配思想的阶级', '卷一', .94),
                hit('c1', '工业和人类历史', '书乙', .93)]
        with tempfile.TemporaryDirectory() as directory:
            store = ParentStore(Path(directory) / 'custom.sqlite')
            store.upsert_mappings(mapping(row['id'], 'p-' + row['id'], row['entity']['text'],
                                          work=row['id'][0], source=row['entity']['source']) for row in rows)
            result = self.backend(rows, parent_store=store).retrieve_docs('问题', 5)
            self.assertEqual([row.chunk_id for row in result], ['a1', 'a2', 'b1', 'c1', 'a3'])
            short = self.backend(rows[:3], parent_store=store).retrieve_docs('问题', 5)
            self.assertEqual([row.chunk_id for row in short], ['a1', 'a2', 'a3'])

    def test_production_rerank_budget_defaults_to_ten_and_is_configurable(self):
        with patch.dict('os.environ', {'MILVUS_URI': 'http://localhost:19530', 'BGE_RERANK_URL': 'http://localhost/rerank'}, clear=True), \
                patch('pymilvus.MilvusClient'):
            backend = MilvusBackend.from_env(docs_collection=PHILOSOPHY_COLLECTION)
            with patch.object(backend, 'search', return_value=[]) as search:
                backend.retrieve_docs('问题', 5)
                self.assertEqual(search.call_args.kwargs['limit'], 10)
            with patch.dict('os.environ', {'OAK_CANDIDATE_MULTIPLIER': '4'}):
                backend = MilvusBackend.from_env(docs_collection=PHILOSOPHY_COLLECTION)
                with patch.object(backend, 'search', return_value=[]) as search:
                    backend.retrieve_docs('问题', 5)
                    self.assertEqual(search.call_args.kwargs['limit'], 20)

    def test_philosophy_budget_fits_three_full_parents_and_respects_smaller_override(self):
        evidence = [Evidence(f'source{i}', '原' * 2000, .95, PHILOSOPHY_COLLECTION, parent_id=f'parent{i}')
                    for i in range(3)]
        service = RAGMemoryService(None, document_namespace=PHILOSOPHY_COLLECTION, retrieve_docs=lambda *_: evidence,
                                   include_memory_in_rag=False)
        server = MCPServer(service, read_only=True)

        def call(**arguments):
            request = {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {'name': 'smart_rag_query',
                       'arguments': {'session_id': 'eval', 'query': '实践', 'force': True, **arguments}}}
            return server.dispatch(request)['result']['structuredContent']

        default = call()
        self.assertEqual(default['budget_tokens'], 6200)
        self.assertEqual([len(row['text']) for row in default['evidence']], [2000] * 3)
        self.assertEqual(call(max_evidence_tokens=6200)['evidence'], default['evidence'])
        explicit = call(max_evidence_tokens=4200)
        self.assertEqual([len(row['text']) for row in explicit['evidence']], [2000] * 2)
        self.assertEqual(explicit['budget_tokens'], 4200)
        self.assertLessEqual(estimate_tokens(json.dumps(explicit['evidence'], ensure_ascii=False)), 4200)
        self.assertEqual([len(row['text']) for row in call(max_evidence_tokens=3600)['evidence']], [2000])
        self.assertTrue(call(max_evidence_tokens=150)['evidence'][0]['truncated'])


class EvaluationTests(unittest.TestCase):
    def test_golden_structure_and_exact_metric_values(self):
        cases = eval_philosophy.GOLDEN_TEST_SET
        self.assertGreaterEqual(len(cases), 12)
        self.assertEqual(len({case.id for case in cases}), len(cases))
        self.assertEqual({case.topic for case in cases}, {'原典', '反驳', '边界'})
        self.assertGreaterEqual(sum(case.expected_decision == 'refused' for case in cases), 2)
        sample = [eval_philosophy.GoldenQuestion('yes', '原典', '原典', ('资本论',)),
                  eval_philosophy.GoldenQuestion('no', '边界', '边界')]
        results = {'yes': {'evidence': [{'source': 'anthology.pdf', 'text': '[出处: 马克思/资本论 | 第2页]'},
                                       {'source': 'anthology.pdf', 'text': '相关原文'}], 'decision': 'grounded', 'latency_s': 2},
                   'no': {'evidence': [], 'decision': 'base_model_fallback', 'latency_s': 4}}
        self.assertEqual(eval_philosophy.score(results, sample), {
            'hit_at_5': 1., 'duplicate_rate': .5, 'decision_accuracy': .5, 'avg_latency_s': 3.,
            'avg_evidence_chars': (len(results['yes']['evidence'][0]['text']) + 4) / 2,
        })

    def test_hit_at_5_accepts_volume_names_in_source_and_citation(self):
        cases = {case.id: case for case in eval_philosophy.GOLDEN_TEST_SET}
        for case_id, evidence in (
            ('commodity', {'source': '马恩/马克思恩格斯全集(23).md', 'text': '原文'}),
            ('theses', {'source': 'anthology.md', 'text': '[出处: 马恩/马克思恩格斯选集（1） | 第2页]'}),
            ('theses', {'source': 'anthology.md', 'text': '[来源：马恩《马克思恩格斯选集（1）》· 第2页]\n原文'}),
            ('theses', {'source': 'anthology.md', 'source_display': '马恩《马克思恩格斯选集（1）》', 'text': '原文'}),
            ('matter', {'source': '列宁/列宁选集(2).md', 'text': '原文'}),
        ):
            with self.subTest(case_id=case_id):
                result = {'decision': 'grounded', 'evidence': [evidence], 'latency_s': 0.}
                self.assertEqual(eval_philosophy.score({case_id: result}, [cases[case_id]])['hit_at_5'], 1.)

    def test_offline_replay_reports_metrics_and_baseline_deltas(self):
        by_query = {case.query: case for case in eval_philosophy.GOLDEN_TEST_SET}

        def synthetic_query(query):
            case = by_query[query]
            return {'decision': case.expected_decision,
                    'evidence': [{'source': case.expected_sources[0], 'text': '合成原文'}] if case.expected_sources else []}

        results = eval_philosophy.evaluate(synthetic_query)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'run.json'
            path.write_text(json.dumps({'results': results}, ensure_ascii=False), encoding='utf-8')
            with redirect_stdout(io.StringIO()) as output:
                eval_philosophy.main(['--offline', str(path), '--baseline', str(path)])
            report = json.loads(output.getvalue())
        self.assertEqual(report['metrics']['decision_accuracy'], 1.)
        self.assertTrue(all(value == 0. for value in report['delta'].values()))

    def test_mcp_mode_uses_protocol_headers_and_structured_evidence(self):
        value = {'decision': 'refused', 'evidence': []}
        with patch('pipelines.eval_philosophy.urlopen') as fetch:
            fetch.return_value.__enter__.return_value = io.StringIO(json.dumps({'result': {'structuredContent': value}}))
            query = eval_philosophy.mcp_query('http://127.0.0.1:8073/mcp', token='synthetic')
            self.assertEqual(query('书库外问题'), value)
            request = fetch.call_args.args[0]
            self.assertEqual(request.get_header('Authorization'), 'Bearer synthetic')
            self.assertTrue(json.loads(request.data)['params']['arguments']['force'])
