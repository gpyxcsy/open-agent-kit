from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from threading import Event, Thread
import time
import unittest
import urllib.request

import yaml


ROOT = Path(__file__).resolve().parents[1]
COMPOSE_PATH = ROOT / 'deploy' / 'compose' / 'docker-compose.yml'


class _StrictUniqueLoader(yaml.SafeLoader):
    pass


def _construct_mapping(loader, node, deep=False):
    loader.flatten_mapping(node)
    mapping = {}
    for key_node, value_node in node.value:
        key = loader.construct_object(key_node, deep=deep)
        if key in mapping:
            raise yaml.constructor.ConstructorError(
                'while constructing a mapping', node.start_mark, f'duplicate key: {key!r}', key_node.start_mark,
            )
        mapping[key] = loader.construct_object(value_node, deep=deep)
    return mapping


_StrictUniqueLoader.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _construct_mapping)


class UnifiedComposeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.compose_text = COMPOSE_PATH.read_text(encoding='utf-8')
        cls.compose = yaml.load(cls.compose_text, Loader=_StrictUniqueLoader)

    def test_yaml_strict_no_duplicate_keys_and_network(self):
        self.assertIsInstance(self.compose, dict)
        self.assertIn('oak-net', self.compose['networks'])
        self.assertIn('services', self.compose)
        self.assertIn('volumes', self.compose)

    def test_default_core_and_only_gateway_published(self):
        services = self.compose['services']
        defaults = {name for name, service in services.items() if 'profiles' not in service}
        self.assertEqual(defaults, {'gateway', 'admin-panel', 'mcp-core', 'memory-engine', 'maintenance'})
        published = {
            name for name, service in services.items()
            if 'profiles' not in service and service.get('ports')
        }
        self.assertEqual(published, {'gateway'})
        self.assertEqual(services['gateway']['ports'], ['${OAK_BIND_IP:-127.0.0.1}:${GATEWAY_PORT:-8000}:8000'])

    def test_profiles_are_exact_and_no_required_interpolation(self):
        services = self.compose['services']
        actual = {
            profile: {name for name, service in services.items() if profile in service.get('profiles', [])}
            for profile in ('vector', 'qq', 'tieba', 'portal')
        }
        self.assertEqual(actual['vector'], {'etcd', 'minio', 'milvus-standalone', 'bge-server', 'mem0-api'})
        self.assertEqual(actual['qq'], {'oak-qq'})
        self.assertEqual(actual['tieba'], {'oak-tieba-mem'})
        self.assertEqual(actual['portal'], {'caddy', 'authelia'})
        for name, service in services.items():
            if service.get('profiles'):
                text = yaml.safe_dump(service, sort_keys=False)
                self.assertNotRegex(text, r'\$\{[^}]+:\?', f'{name} must not block default startup')

    def test_dockerfile_copy_sources_and_qq_import_destinations(self):
        py_df = (ROOT / 'deploy' / 'compose' / 'Dockerfile.oak-py').read_text(encoding='utf-8')
        self.assertIn('maintenance_loop.py', py_df)
        self.assertIn('tieba_entrypoint.py', py_df)
        for dockerfile in (ROOT / 'deploy' / 'compose' / 'Dockerfile.oak-qq', ROOT / 'deploy' / 'compose' / 'Dockerfile.oak-py'):
            for line in dockerfile.read_text(encoding='utf-8').splitlines():
                match = re.match(r'\s*COPY\s+(.+?)\s+(\S+)\s*$', line)
                if not match:
                    continue
                for source in match.group(1).split():
                    self.assertTrue((ROOT / source).exists(), f'{dockerfile.name}: missing COPY source {source}')

        qq_df = (ROOT / 'deploy' / 'compose' / 'Dockerfile.oak-qq').read_text(encoding='utf-8')
        copies = []
        for line in qq_df.splitlines():
            match = re.match(r'\s*COPY\s+(\S+)\s+(\S+)\s*$', line)
            if match:
                copies.append((Path(match.group(1)), match.group(2)))
        for module in ('service.mjs', 'engine.mjs', 'history.mjs'):
            module_path = ROOT / 'deploy' / 'vm2-dsh' / 'oak-qq' / module
            for imported in re.findall(r"from\s+['\"](\.[^'\"]+)['\"]", module_path.read_text(encoding='utf-8')):
                source = (module_path.parent / imported).resolve().relative_to(ROOT)
                self.assertTrue(
                    any((ROOT / src).is_dir() and source.as_posix().startswith(src.as_posix() + '/') or src == source
                        for src, _dst in copies),
                    f'{module}: relative import {imported} not copied into Dockerfile.oak-qq',
                )

    def test_existing_deploy_compose_files_parse_and_are_unchanged(self):
        for rel in (
            'deploy/single-node/docker-compose.yml',
            'deploy/vm1-data/docker-compose.yml',
            'deploy/vm2-dsh/docker-compose.prod.yml',
        ):
            path = ROOT / rel
            yaml.load(path.read_text(encoding='utf-8'), Loader=_StrictUniqueLoader)
            result = subprocess.run(['git', 'diff', '--quiet', '--', rel], cwd=ROOT, check=False)
            self.assertEqual(result.returncode, 0, f'{rel} was modified')

    def test_maintenance_loop_writes_heartbeat_and_stops_cleanly(self):
        spec = importlib.util.spec_from_file_location('maint_loop', ROOT / 'deploy' / 'compose' / 'maintenance_loop.py')
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        with tempfile.TemporaryDirectory() as tmp:
            hb = Path(tmp) / 'heartbeat'
            stop = Event()
            t = Thread(target=mod.run_loop, args=([sys.executable, '-c', 'pass'], 60, hb, stop, 0.05), daemon=True)
            t.start()
            time.sleep(0.2)
            self.assertTrue(hb.exists())
            stop.set()
            t.join(timeout=3)
            self.assertFalse(t.is_alive())

    def test_tieba_gateway_relay_injects_token_and_preserves_headers(self):
        spec = importlib.util.spec_from_file_location('tieba_ep', ROOT / 'deploy' / 'compose' / 'tieba_entrypoint.py')
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        seen = {}

        class MockGW(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers['Content-Length'])
                seen['path'] = self.path
                seen['auth'] = self.headers.get('Authorization')
                seen['uid'] = self.headers.get('X-User-Id')
                seen['body'] = json.loads(self.rfile.read(length))
                out = json.dumps({'jsonrpc': '2.0', 'id': 1, 'result': {'pong': True}}).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            def log_message(self, *_args):
                return

        gw = ThreadingHTTPServer(('127.0.0.1', 0), MockGW)
        relay = ThreadingHTTPServer(('127.0.0.1', 0), mod.gateway_handler(f'http://127.0.0.1:{gw.server_port}', 'gw-secret-tok'))
        for srv in (gw, relay):
            Thread(target=srv.serve_forever, daemon=True).start()
        try:
            req = urllib.request.Request(
                f'http://127.0.0.1:{relay.server_port}/mcp',
                data=json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'ping'}).encode(),
                headers={'Content-Type': 'application/json', 'X-User-Id': 'tieba_forum'},
                method='POST',
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                self.assertEqual(resp.status, 200)
                self.assertEqual(json.loads(resp.read())['result']['pong'], True)
            self.assertEqual(seen['path'], '/mcp/philosophy')
            self.assertEqual(seen['auth'], 'Bearer gw-secret-tok')
            self.assertEqual(seen['uid'], 'tieba_forum')
        finally:
            for srv in (relay, gw):
                srv.shutdown()
                srv.server_close()

    def test_qq_container_relay_routes_tokens_by_path(self):
        script = r"""
import http from 'node:http';
import assert from 'node:assert/strict';
import { createRelay } from './deploy/compose/qq_container.mjs';
const seen = [];
const gw = http.createServer((req, res) => {
  seen.push({ url: req.url, auth: req.headers.authorization });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
});
await new Promise(r => gw.listen(0, '127.0.0.1', r));
const relay = createRelay({
  gatewayUrl: `http://127.0.0.1:${gw.address().port}`,
  gatewayToken: 'gw-tok-123',
  adminToken: 'adm-tok-456',
});
await new Promise(r => relay.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${relay.address().port}`;
for (const p of ['/mcp/philosophy', '/v1/memory/extract', '/api/acl/resolve?subject_id=1']) {
  const r = await fetch(base + p, { method: p.includes('acl') ? 'GET' : 'POST', headers: { Authorization: 'Bearer spoofed' } });
  assert.equal(r.status, 200);
}
assert.equal((await fetch(base + '/forbidden')).status, 404);
assert.equal(seen[0].auth, 'Bearer gw-tok-123');
assert.equal(seen[1].auth, 'Bearer gw-tok-123');
assert.equal(seen[2].auth, 'Bearer adm-tok-456');
relay.close(); gw.close();
"""
        proc = subprocess.run(['node', '--input-type=module', '-e', script], cwd=ROOT, capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)


if __name__ == '__main__':
    unittest.main()
