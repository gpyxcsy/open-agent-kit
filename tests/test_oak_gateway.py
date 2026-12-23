import json
from pathlib import Path
import unittest

from fastapi.testclient import TestClient
import httpx
import yaml

from oak_gateway.app import create_app, MAX_BODY_BYTES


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
        self.assertIn('/var/lib/open-agent-kit/philosophy:/data', services['mcp-core']['volumes'])
        self.assertIn('MCP_PHILOSOPHY_PORT', services['mcp-core']['environment'])
        self.assertIn('127.0.0.1:8073:8073', services['mcp-core']['ports'])


if __name__ == '__main__':
    unittest.main()
