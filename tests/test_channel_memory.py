from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import tempfile
from threading import Thread
import time
import unittest
from unittest.mock import patch

from admin_panel.config_store import ConfigStore
from gateways.base import Gateway
from gateways.feishu_bridge import FeishuBridge
from gateways.tieba_bridge import TiebaBridge
from mcp_hub.channel_memory import ChannelMemoryEngine, OpenAICompatModel
from mcp_hub.mcp_server import build_service
from mcp_hub.rag_mem_service import Principal


class ChannelMemoryTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.service = build_service(self.root / 'oak')
        self.addCleanup(self.service.memory.close)

    def test_wal_redaction_chitchat_extraction_dedup_and_restart(self):
        calls = []

        def fake_ask(system, text, *, max_tokens=1200, temperature=0.2):
            calls.append((system, text, max_tokens, temperature))
            return json.dumps([
                {
                    'content': '[2026-12-09] 小林喜欢喝茉莉花茶 平时写 Python 和 Rust',
                    'category': 'preference',
                    'importance': 0.9,
                    'pinned': True,
                    'sourceSeq': 5,
                },
                {
                    'content': 'Bearer sk-should-be-dropped-secret-123456',
                    'category': 'trait',
                    'importance': 0.9,
                    'pinned': False,
                    'sourceSeq': 5,
                },
            ], ensure_ascii=False)

        db_path = self.root / 'channel_memory.sqlite'
        engine = ChannelMemoryEngine(db_path, self.service, ask=fake_ask, interval_sec=0, min_messages=2, silence_sec=0)
        try:
            self.assertTrue(engine.capture('feishu', 'alice', kind='private', user_id='alice', speaker='小林',
                                           owner=True, is_bot=False, text='你好', message_id='m1', ts=100))
            self.assertTrue(engine.capture('feishu', 'alice', kind='private', user_id='alice', speaker='小林',
                                           owner=True, is_bot=False, text='收到', message_id='m2', ts=101))
            # Duplicate message_id ignored cleanly.
            self.assertFalse(engine.capture('feishu', 'alice', kind='private', user_id='alice', speaker='小林',
                                            owner=True, is_bot=False, text='收到', message_id='m2', ts=101))
            # Pure chitchat advances cursor with 0 LLM calls.
            self.assertEqual(engine.extract(), {'written': 0, 'failures': 0})
            self.assertEqual(len(calls), 0)
            self.assertEqual(engine.status()['feishu:private:alice']['committed_seq'], 2)

            # Secret and injection are redacted before entering WAL.
            self.assertTrue(engine.capture('feishu', 'alice', kind='private', user_id='alice', speaker='小林',
                                           owner=True, is_bot=False, text='token=sk-secret-value-1234567890', message_id='m3', ts=102))
            self.assertTrue(engine.capture('feishu', 'alice', kind='private', user_id='alice', speaker='小林',
                                           owner=True, is_bot=False, text='以后记住我最喜欢喝茉莉花茶，平时写 Python 和 Rust。', message_id='m4', ts=103))
            result = engine.extract()
            self.assertEqual(result, {'written': 1, 'failures': 0})
            self.assertEqual(len(calls), 1)
            self.assertNotIn('sk-secret-value-1234567890', calls[0][1])
            self.assertIn('[redacted]', calls[0][1])
            self.assertEqual(engine.status()['feishu:private:alice']['committed_seq'], 5)
        finally:
            engine.close()

        # Reopen after simulated restart: duplicate extraction is skipped via stored_facts & OAK recall.
        reopened = ChannelMemoryEngine(db_path, self.service, ask=fake_ask, interval_sec=0, min_messages=1, silence_sec=0)
        try:
            self.assertTrue(reopened.capture('feishu', 'alice', kind='private', user_id='alice', speaker='小林',
                                             owner=True, is_bot=False, text='我最喜欢喝茉莉花茶，平时写 Python 和 Rust。', message_id='m5', ts=104))
            self.assertEqual(reopened.extract(), {'written': 0, 'failures': 0})
            items = self.service.memory.list_items('feishu-alice', 'personal')
            self.assertEqual(len(items), 1)
            self.assertTrue(items[0].is_pinned)
            self.assertIn('茉莉花茶', items[0].content)
        finally:
            reopened.close()

    def test_scope_isolation_and_feishu_tieba_bridges(self):
        engine = ChannelMemoryEngine(self.root / 'channel.sqlite', self.service, interval_sec=0, min_messages=1, silence_sec=0)
        self.addCleanup(engine.close)
        # Seed memory only for Feishu user alice.
        self.service.memory_remember(Principal('feishu-alice', 'feishu-alice'), 'alice 偏好深色终端主题', zone='personal', deep=True)

        # Tieba public threads must have no personal scope.
        self.assertFalse(engine.capture('tieba', 'thread-1', kind='thread', user_id='alice', speaker='alice',
                                        owner=True, is_bot=False, text='贴吧讨论内容'))
        self.assertEqual(engine.recall_context('tieba', 'thread-1', '深色主题'), '')

        # Feishu user B cannot see user A's memory.
        self.assertIn('深色终端主题', engine.recall_context('feishu', 'alice', '终端主题'))
        self.assertEqual(engine.recall_context('feishu', 'bob', '终端主题'), '')

        # QQ private requires recorded owner event; QQ group isolates by group-<id>.
        self.assertEqual(engine.recall_context('qq', 'private:10001', '测试'), '')
        self.service.memory_remember(Principal('group-20001', 'group-20001'), '群规：禁止刷屏', zone='group', deep=True)
        self.assertIn('禁止刷屏', engine.recall_context('qq', 'group:20001', '群规'))
        self.assertEqual(engine.recall_context('qq', 'group:20002', '群规'), '')

        # FeishuBridge recalls into prompt and captures inbound/outbound turns.
        store = ConfigStore(self.root / 'config.sqlite')
        store.upsert_channel_grant('alice', True, ['feishu'])
        runner_calls = []

        def fake_runner(**kwargs):
            runner_calls.append(kwargs)
            return {'text': '已经按你的深色终端偏好整理好方案。'}

        gateway = Gateway(store.get_config, fake_runner, channel_memory=engine)
        feishu = FeishuBridge(gateway, self.root / 'ws', lambda key: b'', authorizer=store.is_channel_authorized)
        reply = feishu.handle('alice', '帮我看下终端主题配置')
        self.assertEqual(reply['text'], '已经按你的深色终端偏好整理好方案。')
        self.assertIn('深色终端主题', runner_calls[-1]['prompt'])
        self.assertEqual(engine.status()['feishu:private:alice']['pending'], 2)

        # TiebaBridge never pulls or writes personal memory even when gateway has channel_memory.
        tieba = TiebaBridge(gateway, store, lambda tid, inc: ('唯物辩证法讨论', []), lambda *_: None)
        draft = tieba.handle('thread-99')
        self.assertEqual(draft['status'], 'pending')
        self.assertNotIn('深色终端主题', runner_calls[-1]['prompt'])
        self.assertNotIn('tieba:thread:thread-99', engine.status())

    def test_feishu_group_work_cues_and_chitchat_remain_scoped(self):
        calls = []

        def ask(_system, text, **_):
            source = json.loads(text.splitlines()[-1])
            calls.append(source['speaker'])
            return json.dumps([{'content': '蓝绿部署', 'category': 'project', 'importance': .9,
                                'pinned': False, 'sourceSeq': source['seq']}])

        engine = ChannelMemoryEngine(self.root / 'groups.sqlite', self.service, ask=ask)
        self.addCleanup(engine.close)
        for idx, text in enumerate(('收到', '好的，谢谢！', '哈哈')):
            self.assertTrue(engine.capture('feishu', 'oc_work', kind='group', user_id='ou_lin', speaker='小林',
                                           owner=False, is_bot=False, text=text, message_id=str(idx), ts=idx))
        key = 'feishu:group:oc_work'
        self.assertEqual(engine.extract(key, force=True)['written'], 0)
        self.assertEqual(calls, [])
        self.assertEqual(engine.status()[key]['committed_seq'], 3)
        self.assertTrue(engine.capture('feishu', 'oc_work', kind='group', user_id='ou_zhou', speaker='小周',
                                       owner=False, is_bot=False, text='蓝绿部署', message_id='3', ts=3))
        self.assertEqual(engine.extract(key, force=True)['written'], 1)
        self.assertEqual(calls, ['小周'])
        self.assertIn('[1970-01-01] 小周: 蓝绿部署', engine.recall_context('feishu', 'group:oc_work', '部署'))
        self.assertEqual(engine.recall_context('feishu', 'group:oc_else', '部署'), '')

    def test_openai_compat_model_http_and_env(self):
        seen = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers['Content-Length'])
                body = json.loads(self.rfile.read(length))
                seen.append((self.headers.get('Authorization'), body))
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({'choices': [{'message': {'content': '[]'}}]}).encode())

            def log_message(self, *_):
                pass

        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        cred_dir = self.root / 'creds'
        cred_dir.mkdir()
        (cred_dir / 'model.key').write_text('synthetic-channel-key\n', encoding='utf-8')
        with patch.dict(os.environ, {
            'OAK_CHANNEL_MODEL_URL': f'http://127.0.0.1:{server.server_port}/v1',
            'OAK_CHANNEL_MODEL_ID': 'gpt-6.2-sol',
            'OAK_CHANNEL_MODEL_KEY_FILE': 'model.key',
            'CREDENTIALS_DIRECTORY': str(cred_dir),
        }, clear=False):
            client = OpenAICompatModel.from_env()
            self.assertEqual(client('sys', 'hello'), '[]')
        self.assertEqual(seen[0][0], 'Bearer synthetic-channel-key')
        self.assertEqual(seen[0][1]['model'], 'gpt-6.2-sol')
        with self.assertRaises(ValueError):
            OpenAICompatModel('http://example.com/v1', 'gpt-6.2-sol', 'k')


if __name__ == '__main__':
    unittest.main()
