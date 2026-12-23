import ast
import asyncio
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from fastapi import HTTPException
from fastapi.testclient import TestClient
from starlette.requests import Request
import httpx
import yaml

from oak_gateway.app import create_app, MAX_BODY_BYTES, MAX_UPLOAD_BODY_BYTES, _read_bounded_body


class GatewayTests(unittest.TestCase):
    def client(self, handler=None, **kwargs):
        self.requests = []

        def upstream(request):
            self.requests.append(request)
            return handler(request) if handler else httpx.Response(200, json={'ok': True})

        app = create_app(gateway_token=kwargs.pop('gateway_token', 'gateway-fixture'),
                         admin_token='admin-fixture', memory_engine_token='memory-fixture',
                         mcp_http_token='mcp-fixture', transport=httpx.MockTransport(upstream), **kwargs)
        return TestClient(app)

    def test_authentication(self):
        with self.client() as client:
            for route in ['/v1/status', '/mcp/private'] + [
                    '/v1/memory/' + op for op in ('extract', 'capture', 'recall', 'recent', 'compaction', 'tool')]:
                for token in ('', 'Bearer wrong'):
                    with self.subTest(route=route, token=token):
                        response = client.request('GET' if route == '/v1/status' else 'POST', route,
                                                  headers={'Authorization': token})
                        self.assertEqual(response.status_code, 401)
        with self.client(gateway_token='') as client:
            self.assertEqual(client.get('/v1/status').status_code, 503)
            self.assertEqual(client.post('/mcp/private').status_code, 503)

    def test_public_strips_all_identity_and_markers(self):
        with self.client() as client:
            response = client.post('/mcp/public', headers={
                'Authorization': 'Bearer private-fixture', 'Cookie': 'session=private',
                'X-User-Id': 'owner', 'X-Oak-Gateway-Verified': '1',
                'X-Oak-Gateway-Extra': 'forged', 'X-Api-Key': 'private',
                'Accept': 'application/json', 'MCP-Protocol-Version': '2025-03-26'})
            self.assertEqual(response.status_code, 200)
            headers = self.requests[-1].headers
            for key in ('authorization', 'cookie', 'x-user-id', 'x-oak-gateway-verified',
                        'x-oak-gateway-extra', 'x-api-key'):
                self.assertNotIn(key, headers)
            self.assertEqual(headers['mcp-protocol-version'], '2025-03-26')

    def test_philosophy_route_and_multiple_set_cookie(self):
        def response(request):
            return httpx.Response(200, headers=[
                ('set-cookie', 'one=1; Path=/'), ('set-cookie', 'two=2; Path=/')])
        with self.client(response, mcp_philosophy_token='philosophy-fixture') as client:
            denied = client.post('/mcp/philosophy')
            self.assertEqual(denied.status_code, 401)
            result = client.post('/mcp/philosophy', headers={
                'Authorization': 'Bearer gateway-fixture', 'X-User-Id': '3282484329'})
            self.assertEqual(result.status_code, 200)
            request = self.requests[-1]
            self.assertEqual(str(request.url), 'http://mcp-core:8073/mcp')
            self.assertEqual(request.headers['authorization'], 'Bearer philosophy-fixture')
            self.assertEqual(request.headers['x-user-id'], '3282484329')
            self.assertEqual(result.headers.get_list('set-cookie'), ['one=1; Path=/', 'two=2; Path=/'])

    def test_private_identity_and_protocol(self):
        with self.client() as client:
            response = client.post('/mcp/private', headers={
                'Authorization': 'Bearer gateway-fixture', 'X-User-Id': 'alice',
                'X-Oak-Gateway-Extra': 'forged', 'Accept': 'application/json',
                'MCP-Protocol-Version': '2025-03-26'})
            self.assertEqual(response.status_code, 200)
            request = self.requests[-1]
            self.assertEqual(str(request.url), 'http://mcp-core:8071/mcp')
            self.assertEqual(request.headers['authorization'], 'Bearer mcp-fixture')
            self.assertEqual(request.headers['x-user-id'], 'alice')
            self.assertEqual(request.headers['accept'], 'application/json')
            self.assertEqual(request.headers['mcp-protocol-version'], '2025-03-26')
            self.assertNotIn('x-oak-gateway-extra', request.headers)

    def test_dispatch(self):
        with self.client() as client:
            for op in ('extract', 'capture', 'recall', 'recent', 'compaction', 'tool'):
                with self.subTest(op=op):
                    response = client.post('/v1/memory/' + op, json={'sample': 1},
                                           headers={'Authorization': 'Bearer gateway-fixture'})
                    self.assertEqual(response.status_code, 200)
                    request = self.requests[-1]
                    self.assertEqual(str(request.url), 'http://admin-panel:8080/api/internal/extract-memories'
                                     if op == 'extract' else 'http://memory-engine:8074/' + op)
                    self.assertEqual(request.headers['authorization'],
                                     'Bearer admin-fixture' if op == 'extract' else 'Bearer memory-fixture')

    def test_timeout_and_connection_error(self):
        for exc, expected in ((httpx.ReadTimeout, 504), (httpx.ConnectError, 502)):
            def fail(request):
                raise exc('test', request=request)
            with self.subTest(exc=exc), self.client(fail) as client:
                self.assertEqual(client.post('/mcp/public').status_code, expected)

    def test_bounded_body_and_redirect(self):
        with self.client() as client:
            self.assertEqual(client.post('/mcp/public', content=b'x' * (MAX_BODY_BYTES + 1)).status_code, 413)
            self.assertEqual(self.requests, [])
            self.assertEqual(client.post('/mcp/public', content=b'x' * MAX_BODY_BYTES).status_code, 200)
        with self.client(lambda _: httpx.Response(307, headers={'Location': 'https://example.invalid'})) as client:
            self.assertEqual(client.post('/mcp/public', follow_redirects=False).status_code, 307)
            self.assertEqual(len(self.requests), 1)

    def test_admin_and_memory_keep_one_mib_limit(self):
        with self.client() as client:
            for route in ('/v1/memory/capture', '/api/memory', '/admin/api/memory'):
                with self.subTest(route=route):
                    response = client.post(route, content=b'x' * (MAX_BODY_BYTES + 1),
                                           headers={'Authorization': 'Bearer gateway-fixture'})
                    self.assertEqual(response.status_code, 413)
            self.assertEqual(self.requests, [])

    def test_upload_body_limits_and_timeout(self):
        with self.client() as client:
            for route in ('/api/corpus/upload', '/api/philosophy/upload',
                          '/admin/api/corpus/upload', '/admin/api/philosophy/upload'):
                with self.subTest(route=route):
                    payload = b'x' * (2 * MAX_BODY_BYTES)
                    response = client.post(route, content=payload)
                    self.assertEqual(response.status_code, 200)
                    upstream = self.requests[-1]
                    self.assertEqual(upstream.content, payload)
                    self.assertEqual(upstream.url.path, route.removeprefix('/admin'))
                    self.assertEqual(upstream.extensions['timeout']['read'], 300.0)
                    count = len(self.requests)
                    response = client.post(route, content=b'x', headers={
                        'Content-Length': str(MAX_UPLOAD_BODY_BYTES + 1)})
                    self.assertEqual(response.status_code, 413)
                    self.assertEqual(len(self.requests), count)
            self.assertEqual(client.put('/api/corpus/upload', content=b'x' * (MAX_BODY_BYTES + 1)).status_code, 413)

    def test_chunked_body_boundaries_and_invalid_lengths(self):
        async def read(chunks, limit, headers=()):
            messages = iter([{'type': 'http.request', 'body': chunk, 'more_body': True} for chunk in chunks]
                            + [{'type': 'http.request', 'body': b'', 'more_body': False}])

            async def receive():
                return next(messages)

            request = Request({'type': 'http', 'headers': list(headers)}, receive)
            async with _read_bounded_body(request, limit) as (body, size):
                return body.read(), size

        self.assertEqual(asyncio.run(read([b'ab', b'cd'], 4)), (b'abcd', 4))
        for chunks, limit, headers, status in (
            ([b'ab', b'cde'], 4, (), 413),
            ([b'ab'], 4, ((b'content-length', b'1'),), 400),
            ([b'ab'], 4, ((b'content-length', b'3'),), 400),
            ([b'a'], 4, ((b'content-length', b'-1'),), 413),
            ([b'a'], 4, ((b'content-length', b'9' * 5000),), 413),
            ([b'a'], 4, ((b'content-length', b'1'), (b'content-length', b'1')), 413),
        ):
            with self.subTest(headers=headers), self.assertRaises(HTTPException) as error:
                asyncio.run(read(chunks, limit, headers))
            self.assertEqual(error.exception.status_code, status)
        # Exercise the full upload boundary without retaining a 128 MiB test payload.
        async def upload_boundary(extra):
            async def receive():
                nonlocal remaining
                if remaining:
                    remaining -= 1
                    return {'type': 'http.request', 'body': b'x' * MAX_BODY_BYTES, 'more_body': True}
                return {'type': 'http.request', 'body': b'x' if extra else b'', 'more_body': False}

            remaining = MAX_UPLOAD_BODY_BYTES // MAX_BODY_BYTES
            request = Request({'type': 'http', 'headers': []}, receive)
            async with _read_bounded_body(request, MAX_UPLOAD_BODY_BYTES) as (body, size):
                self.assertEqual(size, MAX_UPLOAD_BODY_BYTES)
                self.assertTrue(body._rolled)
        asyncio.run(upload_boundary(False))
        with self.assertRaises(HTTPException) as error:
            asyncio.run(upload_boundary(True))
        self.assertEqual(error.exception.status_code, 413)

    def test_admin_redirect_headers_and_identity(self):
        cookies = ['one=1; Path=/; HttpOnly', 'two=2; Path=/; Secure']
        location = '/tieba-dsh/?token=fixture%2Bvalue&next=%2F'

        def redirect(_):
            return httpx.Response(302, headers=[('Location', location), ('Cache-Control', 'no-store')]
                                  + [('Set-Cookie', value) for value in cookies])

        with self.client(redirect) as client:
            for prefix in ('', '/admin'):
                result = client.get(prefix + '/api/tieba-dsh/enter', follow_redirects=False)
                self.assertEqual(result.status_code, 302)
                self.assertEqual(result.headers['location'], location)
                self.assertEqual(result.headers['cache-control'], 'no-store')
                self.assertEqual(result.headers.get_list('set-cookie'), cookies)
        identity = {
            'Remote-User': 'alice', 'Remote-Groups': 'admins,users', 'X-Admin-Role': 'admin',
            'X-User-Id': 'alice', 'Authorization': 'Bearer caddy-fixture',
            'Host': 'oak.example', 'Origin': 'https://oak.example', 'Sec-Fetch-Site': 'same-origin',
            'Referer': 'https://oak.example/channels', 'X-Requested-With': 'XMLHttpRequest',
            'Cookie': 'oak_session=fixture', 'Content-Type': 'application/json',
        }
        with self.client() as client:
            for route in ('/api/me', '/api/channels/compaction', '/admin/api/me',
                          '/admin/api/channels/compaction'):
                result = client.get(route, headers={**identity, 'X-Oak-Gateway-Verified': 'forged',
                                                    'X-Forwarded-For': '203.0.113.10', 'X-Forwarded-Proto': 'https'})
                self.assertEqual(result.status_code, 200)
                forwarded = self.requests[-1].headers
                for key, value in identity.items():
                    self.assertEqual(forwarded[key], value)
                self.assertEqual(forwarded['X-Oak-Gateway-Verified'], '1')
                self.assertNotIn('X-Forwarded-For', forwarded)
                self.assertEqual(forwarded['X-Forwarded-Proto'], 'https')

    def test_all_admin_routes_methods_and_raw_query(self):
        source = Path(__file__).resolve().parents[1] / 'admin_panel/app.py'
        tree = ast.parse(source.read_text(encoding='utf-8'))
        routes = [(decorator.func.attr.upper(), ast.literal_eval(decorator.args[0]))
                  for node in ast.walk(tree) if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
                  for decorator in node.decorator_list if isinstance(decorator, ast.Call)
                  and isinstance(decorator.func, ast.Attribute)
                  and isinstance(decorator.func.value, ast.Name) and decorator.func.value.id == 'api'
                  and decorator.func.attr in ('get', 'post', 'put', 'delete', 'patch', 'head', 'options')]
        self.assertEqual(len(routes), 73)
        with self.client() as client:
            for method, path in routes:
                for prefix in ('', '/admin'):
                    with self.subTest(method=method, path=path, prefix=prefix):
                        actual = path
                        for parameter in ('subject_id', 'preset_id', 'operation', 'memory_id', 'zone', 'draft_id', 'action'):
                            actual = actual.replace('{' + parameter + '}', 'fixture')
                        response = client.request(method, prefix + actual + '?q=a%2Fb&q=x+y&empty=', follow_redirects=False)
                        self.assertEqual(response.status_code, 200)
                        if path == '/healthz' and not prefix:
                            self.assertIn('backends', response.json())
                        else:
                            self.assertEqual(self.requests[-1].url.path, actual)
                            self.assertEqual(self.requests[-1].url.query, b'q=a%2Fb&q=x+y&empty=')
            for prefix in ('', '/admin'):
                for method in ('GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD'):
                    response = client.request(method, prefix + '/api/fixture')
                    self.assertEqual(response.status_code, 200)
                    self.assertEqual(self.requests[-1].method, method)

    def test_admin_origin_survives_real_backend(self):
        from admin_panel.app import create_app as create_admin_app
        from admin_panel.config_store import ConfigStore
        from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

        async def check():
            with tempfile.TemporaryDirectory() as root:
                store = ConfigStore(Path(root) / 'config.sqlite')
                backend = create_admin_app(store=store, service=SimpleNamespace(config_store=store),
                                           admin_token='admin-fixture')
                backend = ProxyHeadersMiddleware(backend, trusted_hosts='*')
                gateway = create_app(gateway_token='gateway-fixture', admin_token='admin-fixture', transport=httpx.ASGITransport(
                    app=backend, client=('172.18.0.2', 12345)))
                async with gateway.router.lifespan_context(gateway):
                    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=gateway),
                                                 base_url='http://oak.example') as client:
                        result = await client.put('/api/acl/strict', json={'strict_acl': False}, headers={
                            'Authorization': 'Bearer admin-fixture', 'Origin': 'https://oak.example',
                            'X-Forwarded-Proto': 'https', 'Sec-Fetch-Site': 'same-origin'})
                        self.assertEqual(result.status_code, 200, result.text)
                        result = await client.post('/v1/memory/extract', json={}, headers={
                            'Authorization': 'Bearer gateway-fixture', 'X-Forwarded-For': '203.0.113.10'})
                        # The socket peer remains private, so extraction reaches payload validation.
                        self.assertEqual(result.status_code, 422, result.text)
        with patch.dict(os.environ, {'OAK_INTERNAL_EXTRACT_ALLOW_PRIVATE': '1'}):
            asyncio.run(check())

    def test_memory_http_endpoints_match_gateway(self):
        source = Path(__file__).resolve().parents[1] / 'deploy/enterprise-feishu/im_memory_service.py'
        tree = ast.parse(source.read_text(encoding='utf-8'))
        make_http = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'make_http')
        methods = next(node.value for node in make_http.body if isinstance(node, ast.Assign)
                       and any(isinstance(target, ast.Name) and target.id == 'methods' for target in node.targets))
        endpoints = {ast.literal_eval(key) for key in methods.keys}
        gateway_paths = {route.path for route in create_app().routes}
        for endpoint in endpoints:
            self.assertIn('/v1/memory' + endpoint, gateway_paths)
        self.assertEqual(endpoints, {'/capture', '/recall', '/recent', '/compaction', '/extract', '/tool'})

    def test_health_and_secret_free_status(self):
        def health(request):
            return httpx.Response(405 if request.url.path == '/mcp' else 200)
        with self.client(health) as client:
            result = client.get('/healthz')
            self.assertEqual(result.status_code, 200)
            self.assertEqual(len(result.json()['backends']), 3)
            self.assertTrue(all(row['healthy'] for row in result.json()['backends']))
            status = client.get('/v1/status', headers={'Authorization': 'Bearer gateway-fixture'})
            self.assertEqual(status.status_code, 200)
            for value in ('gateway-fixture', 'admin-fixture', 'mcp-fixture', 'memory-fixture'):
                self.assertNotIn(value, result.text + status.text)
        with self.client(lambda _: httpx.Response(503)) as client:
            self.assertEqual(client.get('/healthz').status_code, 503)

    def test_compose_topology(self):
        path = Path(__file__).resolve().parents[1] / 'deploy/single-node/docker-compose.yml'
        config = yaml.safe_load(path.read_text(encoding='utf-8'))
        services = config['services']
        self.assertEqual(set(services), {'gateway', 'admin-panel', 'mcp-core', 'memory-engine'})
        self.assertEqual([name for name, service in services.items() if 'ports' in service], ['gateway'])
        for name in ('admin-panel', 'memory-engine'):
            self.assertIn('kit_data:/data', services[name]['volumes'])
        for key in ('OAK_IM_MEM_PORT', 'OAK_IM_MEM_TOKEN', 'OAK_EXTRACT_URL', 'OAK_EXTRACT_TOKEN'):
            self.assertIn(key, services['memory-engine']['environment'])

    def test_production_compose_overlay(self):
        path = Path(__file__).resolve().parents[1] / 'deploy/vm2-dsh/docker-compose.prod.yml'
        config = yaml.safe_load(path.read_text(encoding='utf-8'))
        services = config['services']
        self.assertEqual(set(services), {'gateway', 'admin-panel', 'mcp-core', 'memory-engine'})
        self.assertEqual(services['gateway']['ports'], ['127.0.0.1:8000:8000'])
        self.assertIn('group_add', services['admin-panel'])
        admin = services['admin-panel']
        self.assertIn('/var/lib/open-agent-kit/dsh:/var/lib/open-agent-kit/dsh:ro', admin['volumes'])
        self.assertIn('OAK_DSH_LAUNCH_URL_FILE', admin['environment'])
        self.assertIn('--forwarded-allow-ips', admin['command'])
        self.assertIn('/var/lib/open-agent-kit/philosophy:/data', services['mcp-core']['volumes'])
        self.assertIn('MCP_PHILOSOPHY_PORT', services['mcp-core']['environment'])
        self.assertIn('127.0.0.1:8073:8073', services['mcp-core']['ports'])


if __name__ == '__main__':
    unittest.main()
