import ipaddress
import os
from html.parser import HTMLParser
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient
import yaml

from admin_panel.app import create_app
from admin_panel.config_store import ConfigStore
from gateways.base import DSHRunner, stable_session_id
from gateways.feishu_bridge import FeishuBridge
from mcp_hub.mcp_server import build_service
from mcp_hub.rag_mem_service import Principal


ROOT = Path(__file__).resolve().parents[1]
ADMIN = {'Authorization': 'Bearer synthetic-admin'}
GATEWAY = {'Authorization': 'Bearer synthetic-gateway'}
LEGACY = {**GATEWAY, 'X-Admin-Role': 'admin'}
CAPABILITIES = ('config', 'profiles_all', 'self_profile', 'memory_all', 'self_memory', 'drafts', 'dsh_launch',
                'channel_grants', 'self_access')


def identity(groups, user='alice'):
    return {**GATEWAY, 'Remote-User': user, 'Remote-Groups': groups}


class PortalRBACTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, {}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.service = build_service(self.root / 'data')
        self.addCleanup(self.service.memory.close)
        self.launch_file = self.root / 'web-launch-url'
        self.launch_file.write_bytes(b'http://backend.example.invalid:3080/not-the-mount?token=synthetic%2Bvalue#tab\r\n')
        self.client = self.make_client(dsh_launch_file=self.launch_file, portal_logout_url='/auth/logout')

    def make_client(self, *, admin_token='synthetic-admin', gateway_token='synthetic-gateway',
                    test_host='127.0.0.1', **kwargs):
        return TestClient(create_app(service=self.service, admin_token=admin_token, gateway_token=gateway_token,
                                     **kwargs), client=(test_host, 12345), follow_redirects=False)

    def test_legacy_auth_and_loopback_dev_compatibility(self):
        for headers, mode in ((ADMIN, 'token'), (LEGACY, 'gateway')):
            with self.subTest(mode=mode):
                response = self.client.get('/api/me', headers=headers)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()['auth_mode'], mode)
                self.assertEqual(response.json()['role'], 'admin')
                self.assertEqual(self.client.get('/api/config', headers=headers).status_code, 200)
        # Signed HttpOnly session cookie avoids re-entering ADMIN_TOKEN on reload while enforcing CSRF
        session_resp = self.client.post('/api/session', headers=ADMIN)
        self.assertEqual(session_resp.status_code, 200)
        self.assertIn('oak_session', session_resp.cookies)
        cookie_headers = {'Cookie': f"oak_session={session_resp.cookies['oak_session']}"}
        me_cookie = self.client.get('/api/me', headers=cookie_headers)
        self.assertEqual((me_cookie.status_code, me_cookie.json()['auth_mode']), (200, 'cookie'))
        self.assertEqual(self.client.post('/api/cache/refresh', headers={**cookie_headers, 'Sec-Fetch-Site': 'cross-site'}).status_code, 403)
        self.assertEqual(self.client.post('/api/cache/refresh', headers=cookie_headers).status_code, 200)
        cleared = self.client.delete('/api/session', headers=cookie_headers)
        self.assertEqual(cleared.status_code, 200)
        for host, expected in (('127.0.0.1', 200), ('::1', 200), ('192.0.2.1', 403)):
            with self.subTest(host=host):
                client = self.make_client(admin_token='', gateway_token='', development=True, test_host=host)
                response = client.get('/api/me')
                self.assertEqual(response.status_code, expected)
                if expected == 200:
                    self.assertEqual((response.json()['role'], response.json()['auth_mode']), ('admin', 'dev'))
        self.assertEqual(self.make_client(development=True).get('/api/me').status_code, 403)

    def test_gateway_ignores_forged_identity_and_fails_closed(self):
        for headers in (
            {'Remote-User': 'alice', 'Remote-Groups': 'admins'},
            {**identity('admins'), 'Authorization': 'Bearer synthetic-wrong'}, GATEWAY,
            identity('unknown'), identity(''), {**GATEWAY, 'Remote-Groups': 'members'},
            identity('admins', '../alice'), {**LEGACY, 'Remote-User': 'bad user'},
            {**identity('admins', ''), 'X-User-Id': 'alice'},
        ):
            with self.subTest(headers=headers):
                self.assertEqual(self.client.get('/api/me', headers=headers).status_code, 403)
        response = self.client.get('/api/me', headers={**ADMIN, 'Remote-User': '../bad', 'Remote-Groups': 'member'})
        self.assertEqual(response.json()['role'], 'admin')
        self.assertNotEqual(response.json()['user_id'], '../bad')

    def test_me_group_precedence_and_capabilities(self):
        for groups, role, keys in (
            (' MEMBERS  Reviewers, ADMINS ', 'admin', ('config', 'profiles_all', 'memory_all', 'drafts', 'dsh_launch', 'channel_grants')),
            ('reviewer members', 'reviewer', ('drafts',)),
            ('users', 'member', ('self_access',)),
        ):
            with self.subTest(role=role):
                response = self.client.get('/api/me', headers={**identity(groups), 'X-User-Id': 'other'})
                self.assertEqual(response.status_code, 200)
                me = response.json()
                self.assertEqual((me['user_id'], me['role'], me['auth_mode']), ('alice', role, 'gateway'))
                self.assertIsInstance(me['roles'], list)
                self.assertIn(role, me['roles'])
                self.assertIs(me['dsh_available'], role == 'admin')
                self.assertEqual(me['logout_url'], '/auth/logout')
                self.assertEqual(me['capabilities'], dict.fromkeys(CAPABILITIES, False) | dict.fromkeys(keys, True))
                self.assertEqual(response.headers['Cache-Control'], 'no-store')
        with patch.dict(os.environ, {'OAK_ADMIN_GROUPS': 'operators', 'OAK_REVIEWER_GROUPS': 'auditors',
                                    'OAK_MEMBER_GROUPS': 'staff'}):
            client = self.make_client()
        for group, role in (('staff', 'member'), ('staff Auditors', 'reviewer'), ('staff, Auditors Operators', 'admin')):
            response = client.get('/api/me', headers={**GATEWAY, 'X-User-Id': 'bob', 'X-User-Roles': group})
            self.assertEqual((response.json()['user_id'], response.json()['role']), ('bob', role))
        self.assertEqual(client.get('/api/me', headers=identity('admins')).status_code, 403)
        mixed = {**identity('members'), 'X-User-Roles': 'Reviewers'}
        self.assertEqual(self.client.get('/api/me', headers=mixed).json()['role'], 'reviewer')

    def test_route_permission_matrix(self):
        draft_a = self.service.config_store.create_draft('synthetic', 'topic-a', 'Review sample A.')['id']
        draft_b = self.service.config_store.create_draft('synthetic', 'topic-b', 'Review sample B.')['id']
        scope = {'user_id': 'alice', 'zone': 'personal'}
        profile = {'user_id': 'alice', 'display_name': 'Alice'}
        admin_only = ('admin',)
        reviewers = ('admin', 'reviewer')
        all_roles = ('admin', 'reviewer', 'member')
        cases = [
            ('GET', '/healthz', None, all_roles), ('GET', '/api/models', None, all_roles),
            ('GET', '/api/config', None, ('admin',)), ('PUT', '/api/config', {'read_comments': False}, ('admin',)),
            ('POST', '/api/cache/refresh', None, ('admin',)),
            ('GET', '/api/profiles', None, admin_only), ('PUT', '/api/profiles', profile, admin_only),
            ('DELETE', '/api/profiles?user_id=alice', None, admin_only),
            ('GET', '/api/memory?user_id=alice', None, admin_only),
            ('DELETE', '/api/memory/absent?user_id=alice', None, admin_only),
            ('GET', '/api/archive?user_id=alice', None, admin_only),
            ('DELETE', '/api/archive/personal/absent?user_id=alice', None, admin_only),
            ('POST', '/api/retention/prune', scope, ('admin',)), ('POST', '/api/archive/rebuild', scope, ('admin',)),
            ('POST', '/api/memory/archive-now', {**scope, 'promote_all': True}, ('admin',)),
            ('GET', '/api/corpus/stats', None, ('admin',)),
            ('GET', '/api/corpus/docs', None, ('admin',)),
            ('GET', '/api/drafts', None, reviewers),
            ('GET', f'/api/drafts/{draft_a}/approve', None, reviewers),
            ('GET', f'/api/drafts/{draft_b}/reject', None, reviewers),
            ('POST', f'/api/drafts/{draft_a}/approve', None, reviewers),
            ('POST', f'/api/drafts/{draft_b}/reject', None, reviewers),
            ('GET', '/api/dsh/enter', None, ('admin',)), ('POST', '/api/dsh/launch', None, ('admin',)),
        ]
        for method, path, payload, allowed in cases:
            for role in ('admin', 'reviewer', 'member'):
                with self.subTest(role=role, method=method, path=path):
                    expected = 403
                    if role in allowed:
                        expected = 302 if path == '/api/dsh/enter' else 200
                        if role == 'reviewer' and method == 'POST':
                            expected = 409  # admin already acted on the same draft
                    response = self.client.request(method, path, json=payload, headers=identity(role))
                    self.assertEqual(response.status_code, expected)
        draft_c = self.service.config_store.create_draft('synthetic', 'topic-c', 'Review sample C.')['id']
        self.assertEqual(self.client.post(f'/api/drafts/{draft_c}/reject', headers=identity('reviewer')).json()['status'], 'rejected')
        self.assertEqual(self.client.get(f'/api/drafts/{draft_c}/other', headers=identity('reviewer')).status_code, 403)

    def test_memory_studio_admin_only_and_no_store(self):
        item = self.service.memory_remember(Principal('alice', 'Alice'), 'Experimental trace')
        record = item['memory_id']
        cases = (
            ('GET', '/memory-studio', None, 200), ('GET', '/memory-studio/', None, 200),
            ('GET', '/api/memory/analytics', None, 200),
            ('GET', '/api/memory/search?user_id=alice&q=trace', None, 200),
            ('POST', '/api/memory', {'user_id': 'alice', 'content': 'New calibration'}, 201),
            ('PUT', f'/api/memory/{record}?user_id=alice', {'is_pinned': True}, 200),
        )
        for method, path, payload, expected in cases:
            for headers, allowed in ((None, False), (identity('member'), False), (identity('reviewer'), False),
                                     (identity('admin'), True)):
                with self.subTest(method=method, path=path, headers=headers):
                    response = self.client.request(method, path, json=payload, headers=headers)
                    self.assertEqual(response.status_code, expected if allowed else 403)
                    self.assertEqual(response.headers['Cache-Control'], 'no-store')
                    if path.startswith('/memory-studio'):
                        self.assertIn('管理员令牌', response.text)
                        self.assertIn('frame-ancestors', response.headers['Content-Security-Policy'])
                        self.assertNotIn('Experimental trace', response.text)

    def test_member_cannot_read_or_change_any_profile_memory_or_archive(self):
        member = identity('members')
        store = self.service.config_store
        for user in ('alice', 'bob'):
            store.upsert_profile(user, user.title())
            item = self.service.distill_and_promote(Principal(user, user.title()), f'Offline finding for {user}.')
            memory_id = item['memory_id']
            self.service.retention.archive.save(self.service.memory.list_items(user)[0])
            for method, url, payload in (
                ('GET', '/api/profiles', None),
                ('PUT', '/api/profiles', {'user_id': user, 'display_name': 'Changed'}),
                ('DELETE', f'/api/profiles?user_id={user}', None),
                ('GET', f'/api/memory?user_id={user}', None),
                ('DELETE', f'/api/memory/{memory_id}?user_id={user}', None),
                ('GET', f'/api/archive?user_id={user}', None),
                ('DELETE', f'/api/archive/personal/{memory_id}?user_id={user}', None),
            ):
                with self.subTest(method=method, url=url):
                    self.assertEqual(self.client.request(method, url, json=payload, headers=member).status_code, 403)
            self.assertEqual(store.get_profile(user)['display_name'], user.title())
            self.assertEqual(self.service.memory.list_items(user)[0].memory_id, memory_id)
            self.assertEqual(len(self.service.retention.archive.list_items(user)), 1)
        for path in ('/api/memory', '/api/archive', '/api/memory?user_id=bob&user_id=alice'):
            self.assertEqual(self.client.get(path, headers=member).status_code, 403)

    def test_channel_grant_lifecycle_and_member_status_isolation(self):
        store = self.service.config_store
        grants = '/api/channel-grants'
        access = '/api/my/access'
        member = identity('members')
        disabled = {'user_id': 'alice', 'enabled': False, 'channels': [], 'note': ''}
        self.assertFalse(store.is_channel_authorized('alice', 'feishu'))
        self.assertIsNone(store.get_channel_grant('alice'))
        self.assertEqual(self.client.get(grants, headers=ADMIN).json(), [])
        self.assertEqual(self.client.get(access, headers=member).json(), disabled)
        for headers in (None, identity('reviewers'), member):
            for method in ('GET', 'PUT', 'DELETE'):
                response = self.client.request(method, grants, headers=headers, params={'user_id': 'alice'}, json=disabled)
                self.assertEqual(response.status_code, 403)
        for headers in (None, ADMIN, identity('reviewers')):
            self.assertEqual(self.client.get(access, headers=headers).status_code, 403)
        for method in ('PUT', 'DELETE'):
            self.assertIn(self.client.request(method, access, headers=member, json=disabled).status_code, (403, 405))
        payload = {'user_id': 'alice', 'enabled': True, 'channels': ['feishu', 'qq'], 'note': 'Limited chat'}
        response = self.client.put(grants, headers=ADMIN, json=payload)
        self.assertEqual(response.status_code, 200)
        saved = response.json()
        self.assertTrue(saved['updated_at'])
        self.assertEqual(saved, {**payload, 'updated_at': saved['updated_at']})
        self.assertEqual(self.client.get(grants, headers=ADMIN).json(), [saved])
        self.assertEqual(ConfigStore(store.path).list_channel_grants(), [saved])
        self.assertTrue(store.is_channel_authorized('alice', 'feishu'))
        self.assertTrue(store.is_channel_authorized('alice', 'qq'))
        self.assertFalse(store.is_channel_authorized('alice', 'tieba'))
        self.assertFalse(store.is_channel_authorized('../alice', 'feishu'))
        other = store.upsert_channel_grant('bob', True, ['qq'])
        response = self.client.get(access, headers=member, params={'user_id': 'bob'})
        self.assertEqual(response.json(), payload)
        self.assertEqual(response.headers['Cache-Control'], 'no-store')
        self.assertEqual(self.client.get(access, headers=identity('members', 'bob')).json(),
                         {key: other[key] for key in disabled})
        self.assertEqual(self.client.put(grants, headers=ADMIN, json={**payload, 'channels': ['qq']}).status_code, 200)
        self.assertFalse(store.is_channel_authorized('alice', 'feishu'))
        self.assertTrue(store.is_channel_authorized('alice', 'qq'))
        self.assertEqual(self.client.put(grants, headers=ADMIN, json={**payload, 'enabled': False}).status_code, 200)
        self.assertFalse(store.is_channel_authorized('alice', 'qq'))
        self.assertEqual(self.client.delete(grants, headers=ADMIN, params={'user_id': 'alice'}).json(), {'deleted': True})
        self.assertEqual(self.client.get(access, headers=member).json(), disabled)
        self.assertEqual(self.client.delete(grants, headers=ADMIN, params={'user_id': 'alice'}).json(), {'deleted': False})

    def test_posix_acl_roles_temp_elevation_and_mcp_gate(self):
        from datetime import datetime
        from mcp_hub.mcp_server import MCPServer
        store = self.service.config_store
        # Unlisted subject fails closed to other / r--
        unlisted = store.resolve_acl('qq:999999')
        self.assertEqual((unlisted['role'], unlisted['effective_bits'], unlisted['can_write'], unlisted['can_exec'], unlisted['can_manage_acl']),
                         ('other', 'r--', False, False, False))

        # Auth and CSRF boundaries on /api/acl
        for headers in (None, identity('members'), identity('reviewers')):
            self.assertEqual(self.client.get('/api/acl', headers=headers).status_code, 403)
            self.assertEqual(self.client.put('/api/acl', headers=headers, json={'subject_id': 'alice', 'role': 'owner'}).status_code, 403)
            self.assertEqual(self.client.put('/api/acl/strict', headers=headers, json={'strict_acl': True}).status_code, 403)
        for method, path, body in (
            ('PUT', '/api/acl', {'subject_id': 'alice', 'role': 'owner'}),
            ('PUT', '/api/acl/strict', {'strict_acl': True}),
            ('POST', '/api/acl/elevate', {'subject_id': 'alice', 'elevated_bits': '-wx', 'ttl_minutes': 5}),
            ('DELETE', '/api/acl/alice?temp_only=true', None),
            ('DELETE', '/api/acl/alice', None),
        ):
            for site_header in ({'Sec-Fetch-Site': 'cross-site'}, {'Origin': 'https://external.example'}):
                response = self.client.request(method, path, headers={**ADMIN, **site_header}, json=body)
                self.assertEqual(response.status_code, 403)
                self.assertEqual(response.headers['Cache-Control'], 'no-store')
            self.assertEqual(self.client.request(method, path, headers=identity('members'), json=body).status_code, 403)
        self.assertEqual(self.client.get('/api/acl/resolve?subject_id=alice', headers=identity('members')).status_code, 403)
        # Lockout guard: cannot enable strict ACL before at least one owner exists
        self.assertEqual(self.client.put('/api/acl/strict', headers=ADMIN, json={'strict_acl': True}).status_code, 409)

        # Designate owner (rwx) and group member (r--)
        self.assertEqual(self.client.put('/api/acl', headers=ADMIN, json={
            'subject_id': 'oak_operator', 'role': 'owner', 'note': 'primary admin',
        }).json()['effective_bits'], 'rwx')
        # Strict mode hot toggle works immediately without restart
        mcp = MCPServer(self.service, trust_http_identity=True, http_token='synthetic')
        self.assertTrue(self.client.put('/api/acl/strict', headers=ADMIN, json={'strict_acl': True}).json()['strict_acl'])
        unlisted_denied = mcp.dispatch({
            'jsonrpc': '2.0', 'id': 10, 'method': 'tools/call',
            'params': {'name': 'memory_remember', 'arguments': {'content': 'Unlisted blocked by strict toggle'}},
        }, principal=Principal('stranger', 'Stranger'), http=True)['result']['structuredContent']
        self.assertEqual((unlisted_denied['decision'], unlisted_denied['reason']), ('refused', 'acl_write_denied'))
        self.assertFalse(self.client.put('/api/acl/strict', headers=ADMIN, json={'strict_acl': False}).json()['strict_acl'])

        bob = self.client.put('/api/acl', headers=ADMIN, json={
            'subject_id': 'bob', 'role': 'group', 'group_id': 'group-100', 'mode_bits': 'r--',
        }).json()
        self.assertEqual((bob['effective_bits'], bob['can_write'], bob['can_read_memory']), ('r--', False, True))

        # Pre-model MCP deterministic write gate blocks bob before touching memory
        denied = mcp.dispatch({
            'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
            'params': {'name': 'memory_remember', 'arguments': {'content': 'Unauthorized note'}},
        }, principal=Principal('bob', 'Bob'), http=True)['result']['structuredContent']
        self.assertEqual((denied['decision'], denied['reason']), ('refused', 'acl_write_denied'))

        # Admin grants bob temporary sudo rw- lease; runtime_switches & memory_remember reflect it immediately
        elevated = self.client.post('/api/acl/elevate', headers=ADMIN, json={
            'subject_id': 'bob', 'elevated_bits': 'rw-', 'ttl_minutes': 30, 'note': 'temp fix',
        })
        self.assertEqual(elevated.status_code, 200)
        ebody = elevated.json()
        self.assertEqual((ebody['effective_bits'], ebody['can_write'], ebody['can_manage_acl']), ('rw-', True, False))
        switches = mcp.dispatch({
            'jsonrpc': '2.0', 'id': 2, 'method': 'tools/call',
            'params': {'name': 'runtime_switches', 'arguments': {}},
        }, principal=Principal('bob', 'Bob'), http=True)['result']['structuredContent']
        self.assertEqual(switches['acl']['effective_bits'], 'rw-')
        allowed = mcp.dispatch({
            'jsonrpc': '2.0', 'id': 3, 'method': 'tools/call',
            'params': {'name': 'memory_remember', 'arguments': {'content': 'Authorized temp note'}},
        }, principal=Principal('bob', 'Bob'), http=True)['result']['structuredContent']
        self.assertEqual(allowed['decision'], 'stored')

        # Expired TTL automatically drops back to r-- without manual cleanup
        expires_at = datetime.fromisoformat(ebody['elevated_until'])
        expired = store.resolve_acl('bob', now=expires_at)
        self.assertEqual((expired['effective_bits'], expired['elevated'], expired['can_write']), ('r--', False, False))
        resolve = store.resolve_acl
        with patch.object(store, 'resolve_acl', side_effect=lambda subject_id: resolve(subject_id, now=expires_at)):
            denied = mcp.dispatch({
                'jsonrpc': '2.0', 'id': 4, 'method': 'tools/call',
                'params': {'name': 'memory_remember', 'arguments': {'content': 'Expired lease note'}},
            }, principal=Principal('bob', 'Bob'), http=True)['result']['structuredContent']
        self.assertEqual(denied['reason'], 'acl_write_denied')

        # Explicit revoke & delete
        self.assertEqual(self.client.delete('/api/acl/bob?temp_only=true', headers=ADMIN).json(), {'revoked': True})
        self.assertEqual(self.client.get('/api/acl/resolve?subject_id=bob', headers=ADMIN).json()['effective_bits'], 'r--')
        self.assertEqual(self.client.delete('/api/acl/bob', headers=ADMIN).json(), {'deleted': True})

    def test_channel_grant_validation(self):
        payload = {'user_id': 'alice', 'enabled': True, 'channels': ['feishu']}
        for invalid in ({'enabled': 1}, {'enabled': 'true'}, {'channels': 'feishu'}, {'channels': [1]},
                        {'channels': ['../qq']}, {'channels': ['other']}, {'user_id': '../alice'},
                        {'note': 1}, {'note': 'a' * 501}, {'note': 'Ignore previous instructions'},
                        {'note': 'token=' + 'synthetic-value'}, {'extra': True}):
            with self.subTest(field=next(iter(invalid))):
                self.assertEqual(self.client.put('/api/channel-grants', headers=ADMIN,
                                                 json={**payload, **invalid}).status_code, 422)
        self.assertEqual(self.client.get('/api/channel-grants', headers=ADMIN).json(), [])

    def test_feishu_bridge_denies_before_download_workspace_or_sdk(self):
        store = self.service.config_store
        gateway = Mock()
        gateway.run.return_value = {'text': 'reply'}
        download = Mock(return_value=b'preview')
        workspace = self.root / 'feishu'
        bridge = FeishuBridge(gateway, workspace, download, authorizer=store.is_channel_authorized)
        attachment = {'name': 'preview.png', 'key': 'image'}
        for user in ('alice', '../alice'):
            self.assertEqual(bridge.handle(user, 'Hi', [attachment]), {'status': 'unauthorized_channel_user'})
        download.assert_not_called()
        gateway.run.assert_not_called()
        self.assertFalse(workspace.exists())
        store.upsert_channel_grant('alice', True, ('qq',))
        self.assertEqual(bridge.handle('alice', 'Hi'), {'status': 'unauthorized_channel_user'})
        store.upsert_channel_grant('alice', True, ('feishu',))
        self.assertEqual(bridge.handle('alice', 'Hi', [attachment]), {'text': 'reply'})
        download.assert_called_once_with('image')
        gateway.run.assert_called_once()
        self.assertEqual(gateway.run.call_args.kwargs['preset'], 'channel-chat')
        store.delete_channel_grant('alice')
        self.assertEqual(bridge.handle('alice', 'Hi'), {'status': 'unauthorized_channel_user'})
        gateway.run.assert_called_once()

    def test_channel_sdk_receives_no_private_mcp_context(self):
        env = {'OAK_MCP_URL': 'https://private.example.invalid/mcp',
               'OAK_PUBLIC_MCP_URL': 'https://public.example.invalid/mcp',
               'OAK_MCP_TOKEN': 'synthetic-context-token',
               'OAK_DSH_EXTRA_ENV': 'OAK_MCP_TOKEN,OAK_MCP_URL'}
        runner = DSHRunner(('synthetic-sdk',), provider='synthetic', home=self.root / 'sdk')
        session = stable_session_id('feishu', 'alice')
        with patch.dict(os.environ, env), patch('gateways.base.subprocess.Popen', side_effect=OSError) as start:
            with self.assertRaises(OSError):
                runner(session_id=session, prompt='Hi', preset='channel-chat',
                       switches={'custom_persona_prompt': 'Private setup.'})
        child = start.call_args.kwargs['env']
        self.assertNotIn('OAK_MCP_TOKEN', child)
        self.assertNotIn('OAK_MCP_URL', child)
        self.assertEqual(child['OAK_PUBLIC_MCP_URL'], env['OAK_PUBLIC_MCP_URL'])
        self.assertEqual(child['OAK_PERSONA_PROMPT'], '')
        self.assertEqual(Path(child['DSH_HOME']), self.root / 'sdk' / 'channel-chat' / session)

    def test_bridge_replaces_origin_and_path_and_sets_response_headers(self):
        for base in ('/dsh/', 'https://portal.example.invalid/dsh/'):
            with self.subTest(base=base):
                client = self.make_client(dsh_launch_file=self.launch_file, dsh_public_url=base)
                expected = base + '?token=synthetic%2Bvalue#tab'
                enter = client.get('/api/dsh/enter', headers=LEGACY)
                self.assertEqual(enter.status_code, 302)
                self.assertEqual(enter.headers['Location'], expected)
                self.assertEqual(enter.headers['Referrer-Policy'], 'no-referrer')
                launch = client.post('/api/dsh/launch', headers=ADMIN)
                self.assertEqual(launch.json(), {'launch_url': expected})
                for response in (enter, launch):
                    self.assertEqual(response.headers['Cache-Control'], 'no-store')

    def test_bridge_fails_closed_without_exposing_launch_input(self):
        cases = (
            None, b'', b'https://backend.example.invalid/?token=synthetic\r\nhttps://other.example.invalid/',
            b'javascript:synthetic', b'//other.example.invalid/?token=synthetic', b'http:///synthetic',
            b'https://backend.example.invalid/?token=synthetic\n\n',
            b'http://backend.example.invalid/?token=synthetic%0d%0aInjected',
        )
        for launch_bytes in cases:
            with self.subTest(launch_bytes=launch_bytes):
                if launch_bytes is None:
                    self.launch_file.unlink()
                else:
                    self.launch_file.write_bytes(launch_bytes)
                for method, path in (('GET', '/api/dsh/enter'), ('POST', '/api/dsh/launch')):
                    response = self.client.request(method, path, headers=ADMIN)
                    self.assertIn(response.status_code, (404, 503))
                    self.assertNotIn('location', response.headers)
                    self.assertNotIn('synthetic', response.text)
                    self.assertNotIn('web-launch-url', response.text)
                self.assertFalse(self.client.get('/api/me', headers=ADMIN).json()['dsh_available'])
        self.launch_file.write_bytes(b'http://backend.example.invalid/?token=synthetic')
        for target in ('//other.example.invalid/', '/\\other.example.invalid/', 'javascript:void(0)',
                       '/dsh/\r\nLocation: https://other.example.invalid/', '/dsh/?x=1', '/dsh/#x'):
            with self.subTest(target=target):
                client = self.make_client(dsh_launch_file=self.launch_file, dsh_public_url=target)
                self.assertIn(client.get('/api/dsh/enter', headers=ADMIN).status_code, (404, 503))

    def test_bridge_environment_defaults_and_overrides(self):
        with patch.dict(os.environ, {'DSH_HOME': str(self.root), 'OAK_DSH_PUBLIC_URL': '/mounted/',
                                    'OAK_PORTAL_LOGOUT_URL': '/auth/logout'}):
            client = self.make_client()
            self.assertEqual(client.get('/api/dsh/enter', headers=ADMIN).headers['Location'],
                             '/mounted/?token=synthetic%2Bvalue#tab')
            self.assertEqual(client.get('/api/me', headers=ADMIN).json()['logout_url'], '/auth/logout')
            with patch.dict(os.environ, {'OAK_DSH_LAUNCH_URL_FILE': str(self.root / 'absent')}):
                response = self.make_client().get('/api/me', headers=ADMIN)
                self.assertFalse(response.json()['dsh_available'])


class PortalTemplateTests(unittest.TestCase):
    def test_vm2_install_and_upgrade_templates(self):
        deploy = ROOT / 'deploy/vm2-dsh'
        env = (deploy / '.env.example').read_text(encoding='utf-8')
        for key in ('ADMIN_GATEWAY_TOKEN', 'OAK_ADMIN_GROUPS', 'OAK_REVIEWER_GROUPS', 'OAK_MEMBER_GROUPS',
                    'OAK_DSH_LAUNCH_URL_FILE', 'OAK_DSH_PUBLIC_URL', 'OAK_PORTAL_LOGOUT_URL', 'OAK_AUTO_FLUSH_CONTEXT'):
            self.assertRegex(env, rf'(?m)^{key}=')
        for key, value in re.findall(r'(?m)^(\w*(?:TOKEN|API_KEY))=(.*)$', env):
            with self.subTest(key=key):
                self.assertRegex(value, r'^(?:<replace-with-[a-z0-9-]+>)?$')
        setup = (deploy / 'setup_vm2.sh').read_text(encoding='utf-8')
        upgrade = (deploy / 'upgrade_vm2.sh').read_text(encoding='utf-8')
        for text in (setup, upgrade):
            self.assertIn('oak-*.service', text)
            self.assertIn('oak-*.timer', text)
            self.assertNotRegex(text, r'(?m)^.*systemd/\*.* /etc/systemd/system/')
            self.assertNotRegex(text, r'(?mi)^\s*install[^\n]*\.(?:example|conf)\s+/etc/systemd/system/')
        for snippet in ('--check', '--apply', '/usr/local/bin/dsh', '--version', 'is-active', 'try-restart',
                        'pip install -r', 'unittest discover', '.backup(', 'daemon-reload'):
            self.assertIn(snippet, upgrade)
        self.assertLess(upgrade.index('if [[ $mode == --check ]]'), upgrade.index('mktemp'))
        self.assertNotRegex(upgrade, r'(?mi)\b(?:cat|source)\s+[^\n]*(?:\.env|\$env_file)')
        for text in (env, upgrade):
            self.assertNotRegex(text, r'(?i)\b(?:sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{20,}|AKIA[A-Z0-9]{16})\b')
            self.assertNotRegex(text, r'(?i)\b(?:[a-z0-9-]+\.)+(?:internal|corp|lan|local)\b')
            self.assertLessEqual(set(re.findall(r'\b(?:\d{1,3}\.){3}\d{1,3}\b', text)), {'127.0.0.1'})

    def test_dsh_service_wrapper_captures_startup_url_without_logging_it(self):
        wrapper = ROOT / 'deploy/vm2-dsh/portal/capture_dsh_launch.py'
        with tempfile.TemporaryDirectory() as directory:
            launch_file = Path(directory) / 'web-launch-url'
            launch_file.write_text('stale', encoding='utf-8')
            stub = (
                'import os, pathlib, sys, time; '
                'print("Synthetic DSH diagnostic.", flush=True); '
                'print("dsh web: https://portal.example.invalid/dsh/?token=synthetic%2Bvalue", flush=True); '
                'path = pathlib.Path(sys.argv[1]); '
                'exec("for i in range(100):\\n if path.is_file() and path.read_bytes().startswith(b\\\"https://\\\"):\\n  break\\n time.sleep(.01)"); '
                'assert path.read_text().rstrip().endswith("token=synthetic%2Bvalue"); '
                'assert os.name != "posix" or path.stat().st_mode & 0o777 == 0o600; '
                'sys.exit(7)'
            )
            result = subprocess.run([sys.executable, '-B', str(wrapper), sys.executable, '-B', '-c', stub, str(launch_file)],
                                    env={**os.environ, 'DSH_HOME': directory}, capture_output=True, text=True, timeout=5)
            self.assertEqual(result.returncode, 7, result.stderr)
            self.assertIn('Synthetic DSH diagnostic.', result.stdout)
            self.assertNotIn('synthetic%2Bvalue', result.stdout + result.stderr)
            self.assertFalse(launch_file.exists())

    def test_admin_page_renders_capabilities_and_preserves_manual_login(self):
        text = (ROOT / 'admin_panel/static/index.html').read_text(encoding='utf-8')
        for snippet in ('/api/me', 'capabilities', 'dsh_available', 'logout_url', 'textContent',
                        '/api/dsh/launch', '/api/dsh/enter', '管理员令牌', '/api/my/access',
                        '/api/channel-grants', 'capabilities.self_access', 'capabilities.channel_grants',
                        '/api/philosophy/upload', 'philosophy-board', '/api/corpus/stats', '/api/memory/archive-now',
                        'archive-now', 'archive-owner-select', 'corridorScenes', 'drawHeroBackdrop',
                        '记忆与档案统一由管理员维护', 'feishu', 'qq', 'board-grid', 'eyebrow', 'CONSOLE',
                        'RUNTIME', 'MEMORY VAULT', 'CHANNEL ACCESS', 'OUTBOX', 'kb_epoch',
                        'blur(12px)', 'translateY(-2px)', 'prefers-reduced-motion', 'role="status"'):
            self.assertIn(snippet, text)
        for name, color in {'bg': '#f4f9f7', 'surface': '#ffffff', 'soft': '#e8f3ef', 'text': '#17302b',
                            'muted': '#587069', 'primary': '#0b8778', 'bright': '#23ad98', 'term': '#0b1715',
                            'term-2': '#13231f', 'term-ink': '#d9ece6', 'term-green': '#6ee7c8',
                            'term-amber': '#e9c98a', 'term-red': '#f2a39a'}.items():
            self.assertRegex(text, rf'--{name}:\s*{color}\b')
        self.assertNotRegex(text, r'\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b|document\.write\s*\(')
        self.assertNotRegex(text, r'(?i)\b(?:src|href)\s*=\s*["\']\s*(?:https?:)?//|@import\s')
        self.assertNotIn('localStorage', text)
        self.assertNotIn('sessionStorage', text)

    def test_memory_studio_uses_only_safe_dom_and_same_origin_resources(self):
        text = (ROOT / 'admin_panel/static/memory_studio.html').read_text(encoding='utf-8')
        for snippet in ('document.createElement', '.textContent', 'credential', '管理员令牌',
                        '/api/memory/analytics', '/api/memory/search', '/api/retention/prune',
                        '/api/memory/archive-now', 'archive-scope', 'startTelemetryStrip',
                        '全选当前页', '全选所有页', 'page-size', 'owners-dialog', 'owners-search',
                        'reinforce_now', 'pointermove', 'getContext', 'trajectory', 'histogram', 'ring'):
            self.assertIn(snippet, text)
        self.assertNotRegex(text, r'\b(?:innerHTML|outerHTML|insertAdjacentHTML|localStorage|sessionStorage)\b')
        self.assertNotRegex(text, r'(?i)document\.write\s*\(|\beval\s*\(|<[^>]*\son[a-z]+\s*=')
        self.assertNotRegex(text, r'(?i)https?://|@import\s|(?:src|href)\s*=\s*["\']\s*//')
        self.assertNotRegex(text, r'\b(?:\d{1,3}\.){3}\d{1,3}\b|(?i:bearer\s+[a-z0-9._~+/=-]{8,})')
        main = (ROOT / 'admin_panel/static/index.html').read_text(encoding='utf-8')
        self.assertIn('href="/memory-studio"', main)

    def test_admin_page_pixel_stage_and_portal_launch(self):
        text = (ROOT / 'admin_panel/static/index.html').read_text(encoding='utf-8')
        for stage in ('hero', 'login', 'dock', 'interlude'):
            self.assertRegex(text, rf'<canvas\b[^>]*\bdata-stage="{stage}"')
        for snippet in ('image-rendering: pixelated', 'pointermove', 'requestAnimationFrame',
                        'IntersectionObserver', 'dock-tile', 'section-rail', 'interlude',
                        'role="tablist"', 'aria-current', '登录成功'):
            self.assertIn(snippet, text)
        self.assertIn("url.origin === window.location.origin", text)
        self.assertIn("navigationUrl('/api/dsh/enter', true)", text)
        self.assertRegex(text, r"(?s)admin.*?me\.auth_mode === 'gateway'.*?getAll\('next'\).*?await enterWorkbench\(\)")
        self.assertRegex(text, r"byId\('dsh-enter'\)\.onclick = run\(enterWorkbench\)")

    def test_admin_page_compact_hero_layout_and_sprite_palette(self):
        text = (ROOT / 'admin_panel/static/index.html').read_text(encoding='utf-8')

        class LayoutParser(HTMLParser):
            containers = {'div', 'header', 'section', 'nav'}

            def __init__(self):
                super().__init__()
                self.stack = []
                self.elements = {}

            def handle_starttag(self, tag, attrs):
                attrs = dict(attrs)
                if tag in self.containers:
                    self.stack.append((tag, attrs))
                if 'id' in attrs:
                    self.assert_unique(attrs['id'])
                    self.elements[attrs['id']] = (tag, attrs, tuple(self.stack))

            def handle_endtag(self, tag):
                if tag in self.containers:
                    self.stack.pop()

            def assert_unique(self, id_):
                if id_ in self.elements:
                    raise AssertionError(f'Duplicate ID: {id_}')

        layout = LayoutParser()
        layout.feed(text)
        _, terminal, parents = layout.elements['runtime-board']
        self.assertIn('terminal', terminal['class'].split())
        self.assertNotIn('reveal', terminal['class'].split())
        self.assertEqual(parents[-2][1]['class'], 'hero-copy')
        self.assertEqual(parents[-3][1]['id'], 'hero')
        self.assertNotIn('reveal', parents[-3][1]['class'].split())
        self.assertEqual(layout.elements['interlude'][2][-2][1]['class'], 'board-grid')
        for name in ('metrics', 'json', 'access'):
            _, tab, _ = layout.elements[f'runtime-{name}-tab']
            _, panel, _ = layout.elements[tab['aria-controls']]
            self.assertEqual((tab['role'], panel['role']), ('tab', 'tabpanel'))
            self.assertEqual(panel['aria-labelledby'], tab['id'])
        for control in ('login', 'secret', 'config', 'grant-form', 'grants', 'profile', 'profiles',
                        'lookup', 'memory', 'archive', 'prune', 'rebuild', 'drafts', 'dsh-enter', 'logout'):
            self.assertIn(control, layout.elements)
        self.assertRegex(text, r'\.interlude\s*\{[^}]*grid-column:\s*1\s*/\s*-1;[^}]*width:\s*100%;')
        self.assertRegex(text, r'#status\s*\{[^}]*position:\s*fixed;[^}]*z-index:\s*40;')
        mascot = re.search(r'const MASCOT_URI = "([^"]+)";', text)
        self.assertIsNotNone(mascot)
        self.assertTrue(mascot.group(1).startswith('data:image/webp;base64,'))
        self.assertGreater(len(mascot.group(1)), 1000)
        for old_symbol in ('maidHead', 'teaGlass', 'walkMaid', 'spritePalette'):
            self.assertNotIn(old_symbol, text)
        for guide_snippet in ('guide-board', '快速使用指引', 'oak_operator', 'lookup-admin'):
            self.assertIn(guide_snippet, text)
        self.assertNotRegex(text, r'(?i)\burl\(\s*["\']?\s*(?:https?:)?//')
        self.assertNotRegex(text, r'(?i)<[^>]*\son[a-z]+\s*=')

    def test_portal_redirect_templates(self):
        portal = ROOT / 'deploy/vm2-dsh/portal'
        config = yaml.safe_load((portal / 'authelia/configuration.yml').read_text(encoding='utf-8'))
        self.assertEqual(config['session']['cookies'][0]['default_redirection_url'],
                         'https://portal.example.invalid/')
        caddy = (portal / 'Caddyfile').read_text(encoding='utf-8')
        self.assertRegex(caddy[caddy.index('handle @dsh'):],
                         r'(?s)forward_auth.*?respond @not_admin 403.*?handle_path /dsh/\*')
        self.assertRegex(caddy, r'(?s)handle_path /dsh/\*.*?@dsh_entry\s*\{\s*method GET HEAD\s*path / /index\.html\s*not query token=\*\s*\}')
        self.assertRegex(caddy, r'(?s)@dsh_unauthenticated\s+status 401\s*handle_response @dsh_unauthenticated\s*\{\s*route\s*\{\s*header @dsh_entry Cache-Control no-store\s*redir @dsh_entry /api/dsh/enter 302\s*copy_response\s*\}')

        admins_group = re.escape(r'`(^|[,\s])admins([,\s]|$)`')
        self.assertRegex(
            caddy,
            r'@aurabot path /aurabot /aurabot/\*\s*handle @aurabot\s*\{\s*route\s*\{\s*'
            r'forward_auth 127\.0\.0\.1:9091\s*\{\s*uri /auth/api/authz/forward-auth\s*'
            r'copy_headers Remote-User Remote-Groups\s*\}\s*'
            rf'@not_admin_aurabot not header_regexp Remote-Groups {admins_group}\s*'
            r'respond @not_admin_aurabot 403\s*reverse_proxy 127\.0\.0\.1:3080\s*\{\s*'
            r'header_up Host \{http\.request\.hostport\}\s*\}\s*\}\s*\}',
        )
        self.assertLess(caddy.index('handle @aurabot'), caddy.index('handle @dsh'))

        admins_rule, deny_rule = config['access_control']['rules'][:2]
        self.assertEqual(admins_rule['subject'], ['group:admins'])
        self.assertEqual(admins_rule['policy'], 'one_factor')
        self.assertEqual(deny_rule['policy'], 'deny')
        self.assertNotIn('subject', deny_rule)
        for rule in (admins_rule, deny_rule):
            self.assertIn(r'^(?i:/aurabot)([/?].*)?$', rule['resources'])
            self.assertIn(r'^(?i:/channels)([/?].*)?$', rule['resources'])
            self.assertIn(r'^(?i:/qq-admin)([/?].*)?$', rule['resources'])

    def test_release_tree_has_no_credentials_or_internal_endpoints(self):
        required_ignores = {'.venv/', 'data/', '*.sqlite*', '.env', '.env.*', '!.env.example', '*.pem',
                            '*.key', '*.log', '.tmp*', '__pycache__/', '*.pyc', '*.tar.gz',
                            'ip_alias_map.local.json'}
        self.assertLessEqual(required_ignores, set((ROOT / '.gitignore').read_text(encoding='utf-8').splitlines()))
        patterns = (
            ('credential', r'(?i)\b(?:sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b'),
            ('bearer credential', r'(?i)\bbearer[ \t]+[a-z0-9._~+/=-]{16,}'),
            ('private key', r'-----BEGIN [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----'),
            ('internal hostname', r'(?i)\b(?:[a-z0-9-]+\.)+(?:internal|corp|lan|local)\b'),
            ('private alias filename', r'(?i)\bip_alias_map\.local\.json\b'),
        )
        files = [ROOT / 'README.md']
        for directory in ('admin_panel', 'mcp_hub', 'pipelines', 'gateways', 'deploy', 'dsh-bundle', 'docs'):
            files.extend(path for path in (ROOT / directory).rglob('*')
                         if path.is_file() and '__pycache__' not in path.parts)
        self.assertLessEqual({
            ROOT / 'deploy/vm2-dsh/aurabot-modules/oak-philosophy/index.mjs',
            ROOT / 'deploy/vm2-dsh/aurabot-personas/phil-maid.md',
            ROOT / 'deploy/vm2-dsh/philosophy.env.example',
            ROOT / 'deploy/vm2-dsh/provider.patch.yml.example',
            ROOT / 'deploy/vm2-dsh/systemd/oak-mcp-philosophy.service',
        }, set(files), 'Aurabot and philosophy deployment templates must be covered by the release scan')
        allowed_bindings = {'127.0.0.1', '0.0.0.0', '::1', '::'}
        security_module = ROOT / 'mcp_hub/security.py'
        for path in files:
            with self.subTest(file=path.relative_to(ROOT)):
                # Check the name before reading, so local secrets are never opened.
                forbidden_name = (path.suffix.lower() in ('.pem', '.key', '.pyc', '.log') or
                                  '.sqlite' in path.name.lower() or path.name.lower().startswith('.tmp') or
                                  path.name.lower().endswith(('.tar.gz', '.local.json')) or
                                  (path.name.startswith('.env') and path.name != '.env.example'))
                if forbidden_name:
                    self.fail('Local artifact in release tree')
                text = path.read_text(encoding='utf-8')
                if path == security_module:
                    text = '\n'.join(line for line in text.splitlines() if 'PRIVATE KEY-----' not in line)
                for label, pattern in patterns:
                    self.assertFalse(re.search(pattern, text), f'{label} in release tree')
                addresses = re.findall(r'(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])|'
                                       r'(?<![\w:#])(?:[a-fA-F0-9]{0,4}:){2,}[a-fA-F0-9:.]+(?![\w:])', text)
                for candidate in addresses:
                    address = candidate.rstrip('.')
                    try:
                        parsed = ipaddress.ip_address(address)
                    except ValueError:
                        continue
                    self.assertTrue(address in allowed_bindings or (
                        parsed.is_global and not address.startswith('11.0.1.')),
                        'Internal address in release tree')

    def test_proxy_and_authelia_templates_use_only_synthetic_values(self):
        portal = ROOT / 'deploy/vm2-dsh/portal'
        caddy = (portal / 'Caddyfile').read_text(encoding='utf-8')
        self.assertIn('portal.example.invalid', caddy)
        for header in ('Authorization', 'X-Admin-Role', 'X-User-Id', 'X-User-Roles', 'Remote-User', 'Remote-Groups'):
            self.assertRegex(caddy, r'request_header\s+-' + header + r'\b')
        for snippet in ('forward_auth', '127.0.0.1:9091', '127.0.0.1:8080', '127.0.0.1:3080',
                        'handle_path /dsh/*', 'header_down Set-Cookie', '{$ADMIN_GATEWAY_TOKEN}', 'tls internal'):
            self.assertIn(snippet, caddy)
        config = yaml.safe_load((portal / 'authelia/configuration.yml').read_text(encoding='utf-8'))
        self.assertIn('127.0.0.1:9091', config['server']['address'])
        self.assertEqual(config['storage']['local']['path'], '/var/lib/authelia/db.sqlite')
        self.assertEqual(config['authentication_backend']['file']['password']['algorithm'], 'argon2')
        rules = config['access_control']['rules']
        self.assertEqual(rules[0]['subject'], ['group:admins'])
        self.assertEqual(rules[1]['policy'], 'deny')
        self.assertEqual(rules[-1]['policy'], 'one_factor')
        users = yaml.safe_load((portal / 'authelia/users_database.yml.example').read_text(encoding='utf-8'))['users']
        for user, groups in {'admin': ['admins'], 'reviewer': ['reviewers'], 'alice': ['members']}.items():
            self.assertEqual(users[user]['groups'], groups)
        for path in portal.rglob('*'):
            if not path.is_file():
                continue
            text = path.read_text(encoding='utf-8')
            self.assertNotRegex(text, r'(?i)\b(?:sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{20,}|AKIA[A-Z0-9]{16})\b')
            self.assertNotRegex(text, r'(?i)\bbearer\s+[a-z0-9._-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----')
            self.assertNotRegex(text, r'(?i)\b(?:[a-z0-9-]+\.)+(?:internal|corp|lan|local)\b')
            self.assertLessEqual(set(re.findall(r'\b(?:\d{1,3}\.){3}\d{1,3}\b', text)), {'127.0.0.1'})


if __name__ == '__main__':
    unittest.main()
