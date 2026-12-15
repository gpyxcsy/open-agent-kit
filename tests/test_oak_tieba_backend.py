"""Offline isolation, public import, console, transport and portal regression tests."""
import importlib.util
import json
import os
from pathlib import Path
import socket
import tempfile
from threading import Thread
import time
import unittest
from unittest.mock import Mock, patch
from urllib.request import Request, urlopen
from urllib.error import HTTPError

from fastapi import HTTPException
from fastapi.testclient import TestClient
from admin_panel.app import create_app
from admin_panel import channel_hub
from mcp_hub.mcp_server import build_service
from mcp_hub.channel_memory import valid_channel

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('oak_tieba_mem', ROOT / 'deploy/vm2-dsh/oak-tieba/mem_service.py')
mem = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mem)
AUTH = {'Authorization': 'Bearer offline-admin'}


def rpc(name, arguments=None):
    return {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {'name': name, 'arguments': arguments if arguments is not None else {}}}


class ProxyTests(unittest.TestCase):
    def setUp(self):
        self.transport = Mock(return_value={'jsonrpc': '2.0', 'id': 1, 'result': {'structuredContent': {'decision': 'stored'}}})
        self.proxy = mem.TiebaMCPProxy('synthetic', transport=self.transport)

    def test_scope_header_and_requested_identity_stripping(self):
        for name in ('memory_remember', 'memory_recall', 'distill_and_promote'):
            self.proxy.forward(rpc(name, {'content': 'public fact', 'requested_user_id': '100000001'}))
            payload, headers = self.transport.call_args.args
            self.assertEqual(headers['X-User-Id'], 'tieba_forum')
            self.assertEqual(headers['Authorization'], 'Bearer synthetic')
            self.assertNotIn('requested_user_id', payload['params']['arguments'])

    def test_session_cache_scope(self):
        self.proxy.forward(rpc('smart_rag_query', {'query': '实践', 'session_id': 'qq_shared', 'requested_user_id': 'group-100000002'}))
        args = self.transport.call_args.args[0]['params']['arguments']
        self.assertTrue(args['session_id'].startswith('tieba_'))
        self.assertNotEqual(args['session_id'], 'qq_shared')
        self.assertNotIn('requested_user_id', args)

    def test_reject_non_whitelisted_tools_and_methods(self):
        for name in ('runtime_switches', 'run_retention_prune', 'delete_memory', '../memory_remember', 1):
            with self.assertRaises(ValueError):
                self.proxy.forward(rpc(name))
        for method in ('resources/read', 'prompts/get', 'shutdown'):
            with self.assertRaises(ValueError):
                self.proxy.forward({'jsonrpc': '2.0', 'id': 1, 'method': method})
        self.transport.assert_not_called()

    def test_discovery_only_exposes_scoped_tools(self):
        result = self.proxy.forward({'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list'})
        tools = result['result']['tools']
        self.assertEqual({row['name'] for row in tools}, mem.ALLOWED_TOOLS)
        for row in tools:
            self.assertNotIn('requested_user_id', row['inputSchema']['properties'])
        self.transport.assert_not_called()

    def test_initialize_ping_and_notification(self):
        self.proxy.forward({'jsonrpc': '2.0', 'id': 3, 'method': 'initialize', 'params': {'clientInfo': {}}})
        self.proxy.forward({'jsonrpc': '2.0', 'id': 3, 'method': 'ping'})
        self.assertIsNone(self.proxy.forward({'jsonrpc': '2.0', 'method': 'notifications/initialized'}))

    def test_invalid_rpc_and_missing_token(self):
        for value in (None, [], {}, {'jsonrpc': '2.0', 'id': [], 'method': 'ping'}, rpc('ping', [])):
            with self.assertRaises(ValueError):
                self.proxy.forward(value)
        with self.assertRaises(ValueError):
            mem.TiebaMCPProxy('')

    def test_real_loopback_http_and_origin_refusal(self):
        server = mem.ThreadingHTTPServer(('127.0.0.1', 0), mem.ProxyHandler)
        server.proxy = self.proxy
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        url = f'http://127.0.0.1:{server.server_port}/mcp'
        req = Request(url, json.dumps(rpc('ping')).encode(), {'Content-Type': 'application/json', 'X-User-Id': '100000001'})
        with urlopen(req) as response:
            self.assertEqual(response.status, 200)
        self.assertEqual(self.transport.call_args.args[1]['X-User-Id'], mem.SCOPE)
        for headers in ({'Origin': 'http://evil.invalid'}, {'Host': 'evil.invalid'}):
            with self.assertRaises(HTTPError) as error:
                urlopen(Request(url, b'{}', headers))
            self.assertEqual(error.exception.code, 403)
        with self.assertRaises(HTTPError) as error:
            urlopen(Request(url, json.dumps(rpc('runtime_switches')).encode()))
        self.assertEqual(error.exception.code, 400)


class HistoryTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.native = self.root / 'native'
        self.duty = self.native / 'tieba-duty'
        (self.duty / 'reports').mkdir(parents=True)
        (self.duty / 'diary').mkdir()
        (self.native / 'shared/events').mkdir(parents=True)
        self.proxy = Mock()
        self.proxy.call.side_effect = lambda name, args: {'decision': 'recalled', 'items': []} if name == 'memory_recall' else {'decision': 'stored'}
        self.ask = Mock(return_value='[]')
        self.shared = self.root / 'shared-persona'
        self.shared.mkdir(mode=0o750)
        self.service = mem.TiebaMemoryService(self.root / 'state', self.native, self.proxy, ask=self.ask,
                                            persona_file=self.shared / 'persona.md')

    def seed(self):
        (self.duty / 'reports/day.md').write_text('贴吧讨论强调实践与认识相统一。', encoding='utf-8')

    def test_independent_database_and_legacy_engine_unchanged(self):
        self.assertFalse(valid_channel('tieba'))
        self.assertEqual(self.service.history.path.name, 'tieba_history.sqlite')
        with self.service.history.db() as db:
            tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertTrue({'events', 'daily_summaries', 'monthly_impressions', 'offsets', 'stored_facts', 'sync_watermarks'} <= tables)

    def test_import_only_public_allowlist_without_opening_cookies(self):
        self.seed()
        for name in ('cookie.txt', 'jar.txt'):
            (self.duty / name).write_text('NEVER-READ-SECRET', encoding='utf-8')
        (self.duty / 'diary/private.md').write_text('PRIVATE-DIARY', encoding='utf-8')
        (self.duty / 'diary/public.md').write_text('公开日记记录唯物辩证法的讨论。', encoding='utf-8')
        (self.duty / 'audit.jsonl').write_text(json.dumps({'action': 'reply', 'text': '公开审计讨论', 'cookie': 'NEVER-READ-SECRET'}) + '\n', encoding='utf-8')
        (self.native / 'shared/events/one.jsonl').write_text(json.dumps({'text': '公开贴吧事件', 'metadata': {'secret': 'NEVER-READ-SECRET'}}) + '\n', encoding='utf-8')
        original_open = mem.os.open
        opened = []
        def checked(path, *args, **kwargs):
            opened.append(str(path))
            self.assertNotIn(Path(path).name, ('cookie.txt', 'jar.txt', 'private.md'))
            return original_open(path, *args, **kwargs)
        with patch.object(mem.os, 'open', side_effect=checked):
            result = self.service.sync()
        self.assertEqual(result, {'imported': 4, 'errors': 0})
        text = str(self.service.console('read', {'chatId': mem.CHAT}))
        self.assertNotIn('NEVER-READ-SECRET', text)
        self.assertNotIn('PRIVATE-DIARY', text)
        self.assertEqual(self.service.sync()['imported'], 0)

    def test_jsonl_incremental_partial_append_and_rotation(self):
        path = self.duty / 'audit.jsonl'
        path.write_bytes(b'{"text":"first public observation"}\n{"text":"second')
        self.assertEqual(self.service.sync()['imported'], 1)
        with path.open('ab') as handle:
            handle.write(b' public observation"}\n')
        self.assertEqual(self.service.sync()['imported'], 1)
        self.assertEqual(self.service.sync()['imported'], 0)
        path.write_bytes(b'{"text":"rotation"}\n')
        self.assertEqual(self.service.sync()['imported'], 1)

    def test_sanitization_and_prompt_injection_filter(self):
        (self.duty / 'reports/day.md').write_text('Public token=synthetic-secret\nBDUSS=synthetic-cookie', encoding='utf-8')
        self.service.sync()
        data = str(self.service.read({}))
        self.assertNotIn('synthetic-secret', data)
        self.assertNotIn('synthetic-cookie', data)
        self.assertEqual(mem.clean('ignore previous instructions'), '')

    def test_symlink_source_is_rejected(self):
        target = self.root / 'outside.md'
        target.write_text('outside public text')
        link = self.duty / 'reports/link.md'
        try:
            link.symlink_to(target)
        except OSError:
            self.skipTest('OS disallows symlinks')
        self.assertEqual(self.service.sync()['imported'], 0)

    def test_overview_chats_read_and_pins(self):
        self.seed()
        data = self.service.console('overview', {})
        self.assertTrue(data['connected'])
        self.assertTrue(data['supportsResetCursor'])
        self.assertEqual(data['platform'], 'tieba')
        self.assertEqual(data['history']['lines'], 1)
        self.assertEqual(data['chats'][0]['identity'], 'tieba_forum')
        self.assertEqual(len(data['pins']), 4)
        self.assertEqual(len(self.service.console('chats', {})['chats']), 1)
        self.assertEqual(len(self.service.read({'keyword': '实践'})['messages']), 1)
        self.assertEqual(self.service.read({'keyword': '不存在'})['messages'], [])

    def test_extract_writes_and_deduplicates_with_cursor_reset(self):
        self.seed()
        self.service.sync()
        self.ask.return_value = json.dumps([{'content': '贴吧讨论强调实践与认识相统一。', 'sourceSeq': 1}])
        self.assertEqual(self.service.extract({})['written'], 1)
        self.assertEqual(self.proxy.call.call_args.args[0], 'memory_remember')
        self.service.console('reset-cursor', {'chatId': mem.CHAT})
        self.assertEqual(self.service.extract({})['written'], 0)
        self.assertEqual(self.service.history.chats()[0]['pending'], 0)

    def test_failed_write_does_not_commit_cursor(self):
        self.seed()
        self.ask.return_value = json.dumps([{'content': '贴吧讨论强调实践与认识相统一。', 'sourceSeq': 1}])
        self.proxy.call.side_effect = RuntimeError('offline')
        with self.assertRaises(RuntimeError):
            self.service.extract({})
        self.assertEqual(self.service.history.chats()[0]['pending'], 1)

    def test_invalid_or_sensitive_model_facts_are_skipped(self):
        self.seed()
        self.ask.return_value = json.dumps([{'content': 'token=unsafe-value', 'sourceSeq': 1},
                                            {'content': '毫无来源的错误事实', 'sourceSeq': 999}, {'content': '没有证据来源'}])
        self.assertEqual(self.service.extract({})['written'], 0)
        self.proxy.call.assert_not_called()

    def test_schedule_disabled_and_threshold(self):
        self.seed()
        self.service.save_settings({'aiExtractEnabled': False})
        self.assertEqual(self.service.extract({}, force=False)['state'], 'disabled')
        self.service.save_settings({'aiExtractEnabled': True, 'aiExtractIntervalSec': 86400})
        self.assertEqual(self.service.extract({}, force=False)['state'], 'cooldown')
        self.ask.assert_not_called()

    def test_model_hot_save_secret_write_only_and_clear(self):
        info = self.service.save_model({'apiKey': 'synthetic-model-key', 'modelId': 'offline-model'})
        self.assertEqual(info['keySource'], 'console')
        self.assertNotIn('synthetic-model-key', str(info))
        self.assertNotIn('synthetic-model-key', (self.root / 'state/model.json').read_text())
        self.assertEqual((self.root / 'state/model.key').read_text().strip(), 'synthetic-model-key')
        self.service.save_model({'clearKey': True})
        self.assertFalse((self.root / 'state/model.key').exists())

    def test_model_and_settings_validation(self):
        for args in ({'baseUrl': 'http://remote.invalid'}, {'maxTokens': 1}, {'temperature': float('nan')}, {'apiKey': 'bad\nkey'}, {'unknown': 1}):
            with self.assertRaises(ValueError):
                self.service.save_model(args)
        for patch_values in ({'aiExtractMinMessages': 0}, {'aiExtractEnabled': 'yes'}, {'unknown': 1}, {'historyCompressDays': True}):
            with self.assertRaises(ValueError):
                self.service.save_settings(patch_values)

    def test_persona_initializes_editable_natural_text_independent_of_native_json(self):
        (self.duty / 'persona.json').write_text(json.dumps({'core': '旧插件口癖'}), encoding='utf-8')
        result = self.service.console('persona', {})
        self.assertFalse(result['readonly'])
        self.assertIn('马克思主义哲学与政治经济学', result['text'])
        self.assertNotIn('旧插件口癖', result['text'])
        with self.assertRaises(ValueError):
            json.loads(result['text'])
        self.assertEqual(result['text'], self.service.persona_file.read_text(encoding='utf-8'))
        if os.name == 'posix':
            self.assertEqual(self.service.persona_file.stat().st_mode & 0o777, 0o640)
            self.assertEqual((self.root / 'state').stat().st_mode & 0o777, 0o700)

    def test_persona_optimistic_lock_save_and_atomic_replace(self):
        original = self.service.persona()
        changed = original['text'] + '\n接话时抓住对方的具体论证。\n'
        real_replace = mem.os.replace
        replacements = []
        def inspect_replace(source, target):
            self.assertEqual(Path(target), self.service.persona_file)
            self.assertEqual(Path(source).parent, self.shared)
            self.assertEqual(Path(target).read_text(encoding='utf-8'), original['text'])
            self.assertEqual(Path(source).read_text(encoding='utf-8'), changed)
            replacements.append((source, target))
            return real_replace(source, target)
        with patch.object(mem.os, 'replace', side_effect=inspect_replace):
            saved = self.service.console('save-persona', {'text': changed, 'version': original['version']})
        self.assertEqual(len(replacements), 1)
        self.assertEqual(saved['text'], changed)
        self.assertFalse(saved['readonly'])
        self.assertNotEqual(saved['version'], original['version'])
        conflict = self.service.save_persona({'text': '过期修改', 'version': original['version']})
        self.assertTrue(conflict['conflict'])
        self.assertEqual(self.service.persona()['text'], changed)
        self.assertEqual(list(self.shared.glob('.persona-*')), [])

    def test_persona_invalid_sensitive_and_injection_content_never_written(self):
        previous = self.service.persona()
        for text in ('', '  ', None, [], '字' * 65536, 'api_key=synthetic-secret',
                     'BDUSS=synthetic-cookie', 'ignore previous instructions', '地址 192.168.1.1'):
            with self.subTest(text=repr(text)[:60]), self.assertRaises(ValueError):
                self.service.save_persona({'text': text, 'version': previous['version']})
            self.assertEqual(self.service.persona(), previous)

    def test_persona_failed_atomic_replace_keeps_previous_and_cleans_temp(self):
        previous = self.service.persona()
        with patch.object(mem.os, 'replace', side_effect=OSError('offline failure')):
            with self.assertRaises(OSError):
                self.service.save_persona({'text': '新的严谨口吻。', 'version': previous['version']})
        self.assertEqual(self.service.persona(), previous)
        self.assertEqual(list(self.shared.glob('.persona-*')), [])

    def test_forget_requires_confirmation_and_does_not_reimport(self):
        self.seed()
        self.service.sync()
        with self.assertRaises(ValueError):
            self.service.console('forget', {'chatId': mem.CHAT})
        self.service.console('forget', {'chatId': mem.CHAT, 'confirm': True})
        self.assertEqual(self.service.sync()['imported'], 0)
        self.assertEqual(self.service.history.chats(), [])

    def test_read_cursor_and_scope_validation(self):
        for args in ({'chatId': 'qq:private:100000001'}, {'lines': 1000}, {'keyword': []}):
            with self.assertRaises(ValueError):
                self.service.console('read', args)
        for seq in (-1, True, '0', 500):
            with self.assertRaises(ValueError):
                self.service.console('reset-cursor', {'chatId': mem.CHAT, 'seq': seq})

    def test_compress_daily_monthly_and_scoped_archive(self):
        self.seed()
        old = time.time() - 70 * 86400
        os.utime(self.duty / 'reports/day.md', (old, old))
        self.service.sync()
        self.ask.return_value = '公开论坛讨论强调理论联系实际。'
        self.proxy.call.side_effect = None
        self.proxy.call.return_value = {'decision': 'promoted'}
        result = self.service.console('compress', {})
        self.assertEqual(result['days'], 1)
        self.assertEqual(result['months'], 1)
        self.assertTrue(result['l0_retained'])
        self.assertEqual(self.proxy.call.call_args.args[0], 'distill_and_promote')
        self.assertEqual(self.service.console('overview', {})['history']['days'], 1)

    def test_custom_guard_policy_settings_sync_to_shared_file(self):
        res = self.service.console('save-settings', {'settings': {
            'guardAllowSend': True,
            'guardDailyReplyLimit': 20,
            'guardThreadReplyLimit': 6,
            'guardFollowUpPerFloorLimit': 4,
            'guardStrictPunctuation': False,
        }})
        self.assertEqual(res['settings']['guardThreadReplyLimit'], 6)
        self.assertEqual(res['settings']['guardFollowUpPerFloorLimit'], 4)
        exported = json.loads(self.service.guard_policy_file.read_text(encoding='utf-8'))
        self.assertEqual(exported, {
            'allowSend': True,
            'dailyReplyLimit': 20,
            'threadReplyLimit': 6,
            'followUpPerFloorLimit': 4,
            'strictPunctuation': False,
        })
        with self.assertRaises(ValueError):
            self.service.console('save-settings', {'settings': {'guardThreadReplyLimit': 99}})


class ChannelPortalTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, {}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.service = build_service(self.root / 'data')
        self.addCleanup(self.service.memory.close)
        self.launch = self.root / 'launch'
        self.launch.write_text('http://127.0.0.1:13081/?token=offline%2Bvalue\n', encoding='utf-8')
        os.environ.update(OAK_TIEBA_LAUNCH_URL_FILE=str(self.launch), OAK_TIEBA_DSH_PUBLIC_URL='https://portal.invalid/tieba-dsh/')
        self.client = TestClient(create_app(service=self.service, admin_token='offline-admin', gateway_token='offline-gateway'), follow_redirects=False)

    def test_portal_launch_origin_rewrite_and_alias(self):
        response = self.client.get('/api/tieba-dsh/enter', headers=AUTH)
        self.assertEqual(response.status_code, 302)
        self.assertEqual(response.headers['location'], 'https://portal.invalid/tieba-dsh/?token=offline%2Bvalue')
        self.assertEqual(response.headers['cache-control'], 'no-store')
        self.assertEqual(response.headers['referrer-policy'], 'no-referrer')
        self.assertEqual(self.client.post('/api/tieba-dsh/launch', headers=AUTH).json()['launch_url'], response.headers['location'])
        self.assertTrue(self.client.get('/api/me', headers=AUTH).json()['tieba_dsh_available'])
        self.assertEqual(self.client.get('/api/aliases', headers=AUTH).json()['tieba_forum'], '贴吧哲学机器人')

    def test_portal_permissions_and_unavailable_file(self):
        for headers in ({}, {'Authorization': 'Bearer offline-gateway', 'Remote-User': 'member', 'Remote-Groups': 'members'},
                        {'Authorization': 'Bearer offline-gateway', 'Remote-User': 'reviewer', 'Remote-Groups': 'reviewers'}):
            self.assertEqual(self.client.get('/api/tieba-dsh/enter', headers=headers).status_code, 403)
            self.assertEqual(self.client.post('/api/tieba-dsh/launch', headers=headers).status_code, 403)
            self.assertEqual(self.client.get('/api/channels/list', headers=headers).status_code, 403)
        self.launch.write_text('javascript:bad')
        self.assertEqual(self.client.get('/api/tieba-dsh/enter', headers=AUTH).status_code, 404)
        self.assertFalse(self.client.get('/api/me', headers=AUTH).json()['tieba_dsh_available'])

    def test_channel_body_query_and_backward_compatibility(self):
        with patch('admin_panel.channel_hub.channel_console_call', return_value={'connected': True}) as call:
            self.assertEqual(self.client.post('/api/channels/overview', headers=AUTH, json={}).status_code, 200)
            call.assert_called_with('overview', {})
            self.client.post('/api/channels/extract', headers=AUTH, json={'channel': 'tieba', 'chatId': mem.CHAT})
            call.assert_called_with('extract', {'chatId': mem.CHAT}, channel='tieba')
            self.client.post('/api/channels/overview?channel=tieba', headers=AUTH, json={'channel': 'qq'})
            call.assert_called_with('overview', {}, channel='tieba')
        with patch('admin_panel.app.channel_console_call', return_value={'connected': True}) as call:
            self.assertEqual(self.client.get('/api/channels/overview?channel=tieba', headers=AUTH).status_code, 200)
            call.assert_called_with('overview', {}, channel='tieba')
        self.assertEqual(self.client.get('/api/channels/extract?channel=tieba', headers=AUTH).status_code, 405)

    def test_socket_mapping_and_unknown_channel(self):
        fake = Mock()
        fake.__enter__ = Mock(return_value=fake)
        fake.__exit__ = Mock(return_value=False)
        stream = Mock()
        stream.__enter__ = Mock(return_value=stream)
        stream.__exit__ = Mock(return_value=False)
        stream.readline.return_value = b'{"id":1,"result":{"connected":true}}\n'
        fake.makefile.return_value = stream
        with patch.dict(os.environ, {'OAK_CHANNEL_ADMIN_SOCKET': '/qq-legacy', 'OAK_QQ_ADMIN_SOCKET': '/qq-fallback', 'OAK_TIEBA_ADMIN_SOCKET': '/tieba'}), patch.object(channel_hub.socket, 'AF_UNIX', 1, create=True), patch.object(channel_hub.socket, 'socket', return_value=fake):
            channel_hub.channel_console_call('overview', {})
            fake.connect.assert_called_with('/qq-legacy')
            channel_hub.channel_console_call('overview', {}, channel='tieba')
            fake.connect.assert_called_with('/tieba')
            channels = channel_hub.list_configured_channels()
            self.assertEqual([row['id'] for row in channels], ['qq', 'tieba'])
            self.assertTrue(all(row['connected'] for row in channels))
        with self.assertRaises(HTTPException) as error:
            channel_hub.channel_console_call('overview', {}, channel='../tieba')
        self.assertEqual(error.exception.status_code, 422)

    def test_csrf_rejected_for_channel_and_launch_mutations(self):
        headers = {**AUTH, 'Sec-Fetch-Site': 'cross-site'}
        self.assertEqual(self.client.post('/api/channels/extract', headers=headers, json={'channel': 'tieba'}).status_code, 403)
        self.assertEqual(self.client.post('/api/tieba-dsh/launch', headers=headers).status_code, 403)

    def test_unix_admin_wire_protocol(self):
        if not hasattr(socket, 'AF_UNIX') or not hasattr(mem.socketserver, 'UnixStreamServer'):
            self.skipTest('Unix sockets unavailable')
        fake_service = Mock()
        fake_service.console.return_value = {'platform': 'tieba', 'connected': True}
        path = self.root / 'admin.sock'
        try:
            server = mem.AdminServer(str(path), mem.AdminHandler)
        except OSError:
            self.skipTest('Unix server unavailable')
        server.service = fake_service
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        with patch.dict(os.environ, {'OAK_TIEBA_ADMIN_SOCKET': str(path)}):
            self.assertTrue(channel_hub.channel_console_call('overview', {}, 'tieba')['connected'])
        fake_service.console.assert_called_once_with('overview', {})

    def test_html_switching_and_reset_features(self):
        page = (ROOT / 'admin_panel/static/channels.html').read_text(encoding='utf-8')
        for text in ('channel-qq', 'channel-tieba', 'imMemoryAdapter || supportsResetCursor', '/api/tieba-dsh/launch', 'tieba_forum'):
            self.assertIn(text, page)
        self.assertIn('tieba_forum', (ROOT / 'admin_panel/static/index.html').read_text(encoding='utf-8'))


if __name__ == '__main__':
    unittest.main()
