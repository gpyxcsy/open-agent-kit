from contextlib import closing
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
import socketserver
import sqlite3
import tempfile
from threading import Thread
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from admin_panel.channel_hub import channel_console_call
from mcp_hub.context_cache import estimate_tokens
from mcp_hub.rag_mem_service import Principal


SPEC = spec_from_file_location('feishu_memory_service', Path(__file__).resolve().parents[1]
                              / 'deploy/enterprise-feishu/feishu_memory_service.py')
feishu = module_from_spec(SPEC)
SPEC.loader.exec_module(feishu)
GROUP = {'channel': 'feishu', 'chatType': 'group', 'chatId': 'oc_work', 'senderId': 'ou_lin'}
OWNER = {'channel': 'feishu', 'chatType': 'dm', 'chatId': None, 'senderId': 'ou_lin', 'senderName': '小林'}
TOKEN = 'local-test-token'


class FeishuMemoryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.history = self.root / 'group-history.sqlite'
        self.calls = []
        with closing(sqlite3.connect(self.history)) as db, db:
            db.executescript('''
                PRAGMA journal_mode=WAL;
                CREATE TABLE groups (id TEXT PRIMARY KEY, channel TEXT NOT NULL, platform_group_id TEXT NOT NULL);
                CREATE TABLE messages (id TEXT PRIMARY KEY, group_id TEXT NOT NULL, platform_message_id TEXT NOT NULL,
                                       sender_id TEXT NOT NULL, sender_name TEXT NOT NULL, sent_at INTEGER NOT NULL,
                                       received_at INTEGER NOT NULL, text TEXT NOT NULL);
                INSERT INTO groups VALUES ('uuid1', 'feishu', 'oc_work'), ('uuid2', 'qq', '100123'),
                                          ('uuid3', 'telegram', '-100123'), ('uuid4', 'tieba', 'oc_public');
            ''')
        self.memory = self.open_memory()
        self.addCleanup(lambda: self.memory.close())

    def open_memory(self, *, cross_group_owner_recall=False):
        return feishu.FeishuMemory(self.root / 'oak', self.history,
                                   owners=('feishu:ou_lin', 'qq:10001'), ask=self.fake_model,
                                   cross_group_owner_recall=cross_group_owner_recall)

    def fake_model(self, _system, prompt, **_):
        self.calls.append(prompt)
        source = next(row for row in map(json.loads, prompt.splitlines()[3:]) if '部署' in row['text'])
        return json.dumps([{'sourceSeq': source['seq'], 'content': '采用蓝绿部署', 'category': 'conclusion',
                            'importance': .9, 'pinned': False}])

    def add_history(self, key, text, *, sent=1764633600000, arrived=1764633600000, group='uuid1'):
        with closing(sqlite3.connect(self.history)) as db, db:
            db.execute('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                       (key, group, 'om_' + key, 'ou_lin', '小林', sent, arrived, text))

    def start_http(self):
        http = feishu.make_http(self.memory, TOKEN, 0)
        Thread(target=http.serve_forever, daemon=True).start()
        self.addCleanup(http.server_close)
        self.addCleanup(http.shutdown)
        return f'http://127.0.0.1:{http.server_port}'

    def post(self, base, route, data, *, token=TOKEN):
        request = Request(base + route, data=json.dumps(data).encode(), method='POST',
                          headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
        with urlopen(request, timeout=5) as response:
            return json.load(response)

    def test_unified_system_and_overview(self):
        from mcp_hub.channel_memory import UNIFIED_EXTRACT_SYSTEM
        self.add_history('unified', '蓝绿部署')

        def ask(system, prompt, **kwargs):
            self.assertEqual(system, UNIFIED_EXTRACT_SYSTEM)
            return self.fake_model(system, prompt, **kwargs)

        self.memory.ask_override = ask
        self.assertEqual(self.memory.extract({})['written'], 1)
        self.assertEqual(self.memory.console('overview', {})['extractEngine'], 'unified-oak')

    def test_reasoning_effort_persistence_and_validation(self):
        info = self.memory.save_model({'baseUrl': 'http://127.0.0.1:8601/v1',
                                       'modelId': 'test-model', 'reasoningEffort': 'high'})
        self.assertEqual(info['reasoningEffort'], 'high')
        self.assertEqual(self.memory.model.reasoning_effort, 'high')
        self.assertEqual(json.loads(self.memory.model_path.read_text())['reasoningEffort'], 'high')
        for invalid in ('max', None, 1, [], {}):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                self.memory.save_model({'reasoningEffort': invalid})
        self.assertEqual(self.memory.model.reasoning_effort, 'high')

    def test_list_models_filters_and_sorts_without_keys(self):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps({'data': [{'id': value} for value in
                    ('z-model', 'a-model', 'z-model', 'bad model', '', 'bad\nmodel', 3)]}).encode())

        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        result = self.memory.console('list-models', {'baseUrl': f'http://127.0.0.1:{server.server_port}/v1'})
        self.assertEqual(result, {'models': ['a-model', 'z-model']})
        for url in ('http://example.com/v1', 'ftp://127.0.0.1', 'https://user:pass@example.com',
                    'http://127.0.0.1/v1?bad=1', 'http://127.0.0.1/v1#bad'):
            with self.subTest(url=url), self.assertRaises(ValueError):
                self.memory.list_models({'baseUrl': url})

    def test_remote_extract_and_override(self):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        received = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                received.append(payload)
                self.send_response(200)
                self.end_headers()
                source = payload['events'][0]
                self.wfile.write(json.dumps({'ok': True, 'items': [{
                    'sourceSeq': source['seq'], 'content': '采用蓝绿部署',
                    'category': 'conclusion', 'importance': .9, 'pinned': False}]}).encode())

        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.add_history('remote', '蓝绿部署')
        with patch.dict(os.environ, {'OAK_EXTRACT_URL': f'http://127.0.0.1:{server.server_port}/extract',
                                     'OAK_EXTRACT_TOKEN': ''}):
            self.memory.ask_override = None
            self.assertEqual(self.memory.extract({})['written'], 1)
            self.assertEqual(len(received), 1)
            self.assertEqual(received[0]['chatKind'], 'group')
            self.memory.ask_override = self.fake_model
            self.add_history('override', '部署完成', arrived=1764633601000)
            self.assertEqual(self.memory.extract({})['failures'], 0)
            self.assertEqual(len(received), 1)
        with self.assertRaises(ValueError):
            self.memory._remote_ask('http://example.com/extract', '')

    def test_wal_poll_resumes_deduplicates_and_captures_late_arrivals(self):
        self.add_history('a', '收到')
        self.add_history('other', '收到', group='uuid2')
        self.add_history('public', '不应收录部署规则', group='uuid4')
        self.assertEqual(self.memory.poll_history(), 2)
        self.assertEqual(self.memory.engine.status()['qq:group:100123']['pending'], 1)
        self.assertNotIn('tieba:group:oc_public', self.memory.engine.status())
        key = 'feishu:group:oc_work'
        self.assertEqual(self.memory.extract({'chatId': key})['written'], 0)
        self.assertEqual(self.calls, [])
        self.assertEqual(self.memory.engine.status()[key]['committed_seq'], 1)
        self.memory.close()
        self.memory = self.open_memory()
        self.assertEqual(self.memory.poll_history(), 0)
        self.add_history('b', '蓝绿部署', sent=1764633500000)
        self.assertEqual(self.memory.capture({**GROUP, 'text': '蓝绿部署', 'messageId': 'om_b', 'senderName': '小林'})['captured'], True)
        self.assertEqual(self.memory.poll_history(), 0)
        self.add_history('c', '部署完成', sent=1764633300000, arrived=1764633601000)
        self.assertEqual(self.memory.poll_history(), 1)
        self.assertEqual(self.memory.extract({'chatId': key})['written'], 1)
        facts = self.memory.service.memory.list_items('group-oc_work', 'group')
        self.assertEqual(len(facts), 1)
        self.assertRegex(facts[0].content, r'^\[\d{4}-\d{2}-\d{2}\] 小林: 采用蓝绿部署$')
        self.assertEqual(self.memory.engine.status()[key]['pending'], 0)
        self.assertIn('蓝绿部署', self.memory.recall({**GROUP, 'chatType': 'thread', 'query': '部署'})['context'])
        self.assertIn('蓝绿部署', self.memory.recall({**GROUP, 'query': '部署'}).get('recentGroupContext', ''))
        self.assertIn('蓝绿部署', self.memory.recent(GROUP).get('recentGroupContext', ''))
        self.assertEqual(self.memory.recall({**GROUP, 'chatId': 'oc_other', 'query': '部署'})['context'], '')

    def test_owner_work_recall_across_channels_and_sessions(self):
        self.memory.close()
        self.memory = self.open_memory(cross_group_owner_recall=True)
        self.add_history('work', '蓝绿部署')
        self.add_history('telegram', '蓝绿部署', group='uuid3')
        self.assertEqual(self.memory.poll_history(), 2)
        self.assertEqual(self.memory.extract({})['written'], 2)
        service = self.memory.service
        owner = Principal('oak_operator', 'operator')
        service.memory_remember(owner, '部署交接记录', zone='handoff')
        service.memory_remember(owner, '部署架构决策', zone='personal')
        service.memory_remember(owner, '私下喜欢蓝色主题', zone='personal', deep=True)

        response = self.memory.recall({**GROUP, 'chatId': 'oc_other', 'sessionId': 'work-b', 'query': '部署'})
        context = response['context']
        self.assertIn('[跨群工作记忆 · feishu:oc_work]', context)
        self.assertIn('[所属人工作记忆 · 交接]', context)
        self.assertIn('[所属人工作记忆 · 个人]', context)
        self.assertLessEqual(estimate_tokens(response['ownerContext']), 600)
        self.assertLessEqual(estimate_tokens(context), 1400)
        self.assertNotIn('蓝色主题', context)
        self.assertEqual(self.memory.recall({**GROUP, 'chatId': 'oc_other', 'senderId': 'ou_guest',
                                             'sessionId': 'work-b', 'query': '部署'}), {'context': ''})
        guest = {'channel': 'telegram', 'chatType': 'direct', 'senderId': 'ou_lin', 'sessionId': 'dm-b', 'query': '部署'}
        self.assertEqual(self.memory.recall(guest), {'context': ''})
        self.assertEqual(self.memory.recall({**OWNER, 'senderId': 'ou_guest', 'senderName': '', 'chatId': 'ou_lin', 'query': '部署'}),
                         {'context': ''})
        self.assertIn('蓝绿部署', self.memory.recall({**OWNER, 'sessionId': 'owner-dm', 'query': '部署'})['context'])
        self.assertIn('蓝绿部署', self.memory.recall({**guest, 'chatType': 'thread', 'chatId': '-100123'})['context'])

    def test_legacy_feishu_watermark_does_not_skip_new_channels(self):
        self.add_history('old-feishu', '收到', arrived=1764633601000)
        self.assertEqual(self.memory.poll_history(), 1)
        self.add_history('older-telegram', '蓝绿部署', group='uuid3')
        with self.memory._db() as db:
            db.execute('DELETE FROM sync_watermarks WHERE source != ?', (self.history.resolve().as_uri(),))
        self.memory.close()
        self.memory = self.open_memory()
        self.assertEqual(self.memory.poll_history(), 1)
        self.assertEqual(self.memory.poll_history(), 0)
        overview = self.memory.console('overview', {})
        self.assertEqual(overview['platform'], 'im')
        self.assertEqual([row['chatId'] for row in overview['chats']], ['feishu:group:oc_work', 'telegram:group:-100123'])
        rows = self.memory.console('read', {'chatId': 'telegram:group:-100123'})['messages']
        self.assertEqual([row['text'] for row in rows], ['蓝绿部署'])

    def test_web_compaction_uses_existing_web_principal(self):
        self.memory.ask_override = lambda *args, **kwargs: json.dumps([
            {'content': '[2026-12-23] 生产数据库迁移改为双写', 'category': 'project', 'importance': 0.8, 'pinned': False, 'sourceSeq': 1}
        ], ensure_ascii=False)
        data = {'channel': 'web', 'chatType': 'direct', 'chatId': 'oak_operator', 'sessionId': 'web-session',
                'compactionId': 'web-summary', 'summary': '生产数据库迁移改为双写'}
        self.assertTrue(self.memory.compaction(data)['queued'])
        self.memory.sync_compactions()
        items = self.memory.service.memory.list_items('oak_operator', 'personal')
        self.assertTrue(any('数据库迁移' in item.content for item in items))
        self.assertEqual(self.memory.recall({**OWNER, 'senderId': 'ou_guest', 'senderName': '', 'query': '数据库迁移'}), {'context': ''})

    def test_compaction_strips_pure_template_and_rejects_empty_extraction(self):
        pure = (
            '### Intent and Constraints\n- 仅巡逻马克思主义哲学吧\n\n'
            '### Current State\n- 当轮剩余 5 条\n\n'
            '### Next Action\n- 读取 tieba_thread\n'
        )
        res = self.memory.compaction({**OWNER, 'sessionId': 's-tmpl', 'compactionId': 'c-tmpl', 'summary': pure})
        self.assertFalse(res['queued'])
        self.memory.ask_override = lambda *args, **kwargs: '[]'
        res2 = self.memory.compaction({**OWNER, 'sessionId': 's-empty', 'compactionId': 'c-empty', 'summary': '### Completed Work\n闲聊结束'})
        self.assertTrue(res2['queued'])
        self.memory.sync_compactions()
        with self.memory._db() as db:
            state = db.execute("SELECT state FROM feishu_compactions WHERE id='c-empty'").fetchone()['state']
        self.assertEqual(state, 'rejected')

    def test_auth_http_capture_recall_compaction_restart_and_tools(self):
        base = self.start_http()
        with urlopen(base + '/healthz', timeout=3) as response:
            self.assertEqual(json.load(response), {'ok': True})
        with self.assertRaises(HTTPError) as error:
            self.post(base, '/capture', OWNER, token='bad-token')
        self.assertEqual(error.exception.code, 401)
        self.assertTrue(self.post(base, '/capture', {**OWNER, 'text': '今天讨论上线', 'messageId': 'dm-1'})['captured'])
        self.assertTrue(self.post(base, '/capture', {**OWNER, 'text': '说明已发送', 'messageId': 'dm-2', 'isBot': True})['captured'])
        self.assertEqual(self.memory.engine.status()['feishu:private:ou_lin']['pending'], 2)
        service = self.memory.service
        service.memory_remember(Principal('oak_operator', 'operator'), '个人终端使用深色主题', deep=True)
        self.assertIn('深色主题', self.post(base, '/recall', {**OWNER, 'query': '终端主题'})['context'])
        self.memory.service.config_store.upsert_profile('feishu-ou_lin', '林工', '回复称呼林工，结论先行')
        speaker_res = self.post(base, '/recall', {**GROUP, 'senderId': 'ou_lin', 'senderName': '小林', 'query': '部署'})
        self.assertIn('当前发言人称呼：林工', speaker_res.get('speakerPrompt', ''))
        self.assertIn('平台名：小林', speaker_res.get('speakerPrompt', ''))
        self.assertIn('回复称呼林工，结论先行', speaker_res.get('speakerPrompt', ''))
        guest = {**OWNER, 'senderId': 'ou_guest'}
        self.assertEqual(self.post(base, '/recall', {**guest, 'query': '终端主题'})['context'], '')
        tool_args = {'tool': 'memory_recall', 'arguments': {'query': '终端主题', 'include_pinned': True}}
        self.assertTrue(self.post(base, '/tool', {**OWNER, **tool_args})['structuredContent']['items'])
        self.assertEqual(self.post(base, '/tool', {**guest, **tool_args})['structuredContent']['items'], [])
        tool_write = self.post(base, '/tool', {**GROUP, 'tool': 'memory_remember',
                                             'arguments': {'content': '群组故障响应走工单', 'zone': 'personal',
                                                           'requested_user_id': 'ou_lin'}})
        self.assertEqual(tool_write['structuredContent']['decision'], 'stored')
        self.assertTrue(isinstance(tool_write['value']['content'], list))
        self.assertEqual(len(service.memory.list_items('group-oc_work', 'group')), 1)
        rag_group = self.post(base, '/tool', {**GROUP, 'sessionId': 's-group', 'tool': 'smart_rag_query',
                                              'arguments': {'session_id': 'forged', 'query': '部署',
                                                            'requested_user_id': 'ou_lin'}})
        self.assertNotEqual(rag_group['structuredContent'].get('reason'), 'unauthorized_scope')
        self.memory.ask_override = lambda *args, **kwargs: json.dumps([
            {'content': '[2026-12-23] 会话压缩摘要提到本月发布主线采用分批回滚', 'category': 'project', 'importance': 0.8, 'pinned': False, 'sourceSeq': 1}
        ], ensure_ascii=False)
        payload = {**GROUP, 'sessionId': 'session-a', 'compactionId': 'summary-a', 'summary': '本月发布主线采用分批回滚'}
        self.assertTrue(self.post(base, '/compaction', payload)['queued'])
        self.assertFalse(self.post(base, '/compaction', payload)['queued'])
        self.memory.sync_compactions()
        self.assertTrue(list((self.root / 'oak' / 'archive').rglob('*.md')))
        self.memory.close()
        self.memory = self.open_memory()
        # Use an unrelated search to establish the session-specific pending injection.
        with patch.object(self.memory.engine, 'recall_context', return_value=''):
            self.assertEqual(self.memory.recall({**GROUP, 'sessionId': 'session-b', 'query': '进度'})['context'], '')
            self.assertIn('分批回滚', self.memory.recall({**GROUP, 'sessionId': 'session-a', 'query': '进度'})['context'])
            self.assertEqual(self.memory.recall({**GROUP, 'sessionId': 'session-a', 'query': '进度'})['context'], '')

    def test_strict_acl_and_group_aliases_cannot_merge_feishu_scopes(self):
        store = self.memory.service.config_store
        store.update_config({'strict_acl': True})
        self.add_history('work', '蓝绿部署')
        self.memory.poll_history()
        self.assertEqual(self.memory.extract({})['failures'], 1)
        store.upsert_acl('group-oc_work', 'group', group_id='shared', mode_bits='rwx')
        store.upsert_acl('group-oc_other', 'group', group_id='shared', mode_bits='rwx')
        self.assertEqual(self.memory.extract({})['written'], 1)
        self.assertIn('蓝绿部署', self.memory.recall({**GROUP, 'query': '部署'})['context'])
        self.assertEqual(self.memory.recall({**GROUP, 'chatId': 'oc_other', 'query': '部署'})['context'], '')

    def test_enterprise_internal_ip_preserved_when_enabled_while_credentials_redacted(self):
        with patch.dict(os.environ, {'OAK_ALLOW_INTERNAL_IPS': '1'}):
            self.add_history('ip1', '工单 SHSJ-900：cell 节点地址 10.20.30.40:8090')
            self.add_history('ip2', 'password=super-secret-123')
            self.memory.poll_history()

            def ip_model(_system, prompt, **_):
                rows = [json.loads(line) for line in prompt.splitlines()[3:]]
                self.assertIn('10.20.30.40:8090', rows[0]['text'])
                self.assertNotIn('super-secret-123', prompt)
                return json.dumps([{'sourceSeq': rows[0]['seq'], 'content': 'cell 节点地址为 10.20.30.40:8090',
                                    'category': 'project', 'importance': 0.9, 'pinned': False}])

            self.memory.ask_override = ip_model
            self.assertEqual(self.memory.extract({})['written'], 1)
            recalled = self.memory.recall({**GROUP, 'query': 'cell 节点地址'})['context']
            self.assertIn('10.20.30.40:8090', recalled)
            self.assertNotIn('super-secret-123', recalled)

    @unittest.skipUnless(hasattr(socketserver, 'ThreadingUnixStreamServer'), 'Python lacks Unix stream servers')
    def test_admin_socket_overview_extract_and_persistent_settings(self):
        path = self.root / 'admin.sock'
        admin = feishu.make_admin(self.memory, path)
        Thread(target=admin.serve_forever, daemon=True).start()
        self.addCleanup(admin.server_close)
        self.addCleanup(admin.shutdown)
        self.add_history('a', '蓝绿部署')
        self.memory.poll_history()
        with patch.dict(os.environ, {'OAK_CHANNEL_ADMIN_SOCKET': str(path)}):
            overview = channel_console_call('overview', {})
            self.assertEqual(overview['platform'], 'im')
            self.assertEqual(overview['chats'][0]['pending'], 1)
            self.assertGreaterEqual(overview['chats'][0]['latest_seq'], 1)
            self.assertEqual(channel_console_call('extract', {'chatId': overview['chats'][0]['chat_id']})['written'], 1)
            reset = channel_console_call('reset-cursor', {'chatId': overview['chats'][0]['chat_id'], 'seq': 0})
            self.assertEqual(reset['committed_seq'], 0)
            settings = channel_console_call('save-settings', {'settings': {'aiExtractMinMessages': 3}})
            self.assertEqual(settings['settings']['aiExtractMinMessages'], 3)
            out = channel_console_call('save-model', {'baseUrl': 'http://127.0.0.1:8601/v1',
                                                     'modelId': 'test-model', 'apiKey': 'sample-fixture'})
            self.assertEqual(out['keySource'], 'console')
            self.assertNotIn('apiKey', out)
            self.assertEqual(channel_console_call('get-model', {})['modelId'], 'test-model')
        self.memory.close()
        self.memory = self.open_memory()
        self.assertEqual(self.memory.settings_view()['aiExtractMinMessages'], 3)
        self.assertEqual(self.memory.console('get-model', {})['modelId'], 'test-model')


if __name__ == '__main__':
    unittest.main()
