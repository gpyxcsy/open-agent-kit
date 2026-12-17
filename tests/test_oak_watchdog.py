"""Watchdog regressions: real HTTP auth, cooldown identity and durable state."""
import importlib.util
import io
import json
import os
from contextlib import ExitStack, redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
import tempfile
from threading import Thread
import unittest
from unittest.mock import patch
import uuid


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('oak_watchdog', ROOT / 'deploy/vm2-dsh/oak_watchdog.py')
watchdog = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(watchdog)


class URLAuthTests(unittest.TestCase):
    def setUp(self):
        # Generate test-only credentials; no deployed token or personal ID is used.
        self.token = uuid.uuid4().hex
        self.requests = []
        token, requests = self.token, self.requests

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                auth = self.headers.get('Authorization')
                requests.append((self.path, auth))
                status = 200 if auth == f'Bearer {token}' else 403
                if self.path == '/unauthorized':
                    status = 401
                if self.path == '/redirect':
                    self.send_response(302)
                    self.send_header('Location', self.server.redirect_url)
                    self.end_headers()
                    return
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({'status': 'ok'} if status == 200 else {
                    'detail': 'Administrator authentication required',
                }).encode())

            def log_message(self, *args):
                pass

        self.handler = Handler
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.thread = Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.thread.join)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.url = f'http://127.0.0.1:{self.server.server_port}/healthz'
        env = patch.dict(os.environ, {'WATCHDOG_TEST_TOKEN': self.token, 'OAK_WATCHDOG_BEARER_ENV': ''})
        env.start()
        self.addCleanup(env.stop)

    def test_inline_env_auth_200_and_unauthenticated_403(self):
        self.assertEqual(watchdog.check_urls([f'WATCHDOG_TEST_TOKEN@{self.url}']), [])
        self.assertEqual(self.requests[-1][1], f'Bearer {self.token}')
        keys = []
        self.assertEqual(watchdog.check_urls([self.url], keys=keys, label='local'),
                         [f'{self.url} HTTP 403'])
        self.assertEqual(keys, [f'url:local:{self.url}'])

    def test_http_401_retains_status_code(self):
        url = self.url.replace('/healthz', '/unauthorized')
        self.assertEqual(watchdog.check_urls([url]), [f'{url} HTTP 401'])

    def test_default_env_and_inline_override(self):
        with patch.dict(os.environ, {'WATCHDOG_WRONG_TOKEN': uuid.uuid4().hex,
                                     'OAK_WATCHDOG_BEARER_ENV': 'WATCHDOG_TEST_TOKEN'}):
            self.assertEqual(watchdog.check_urls([self.url]), [])
            self.assertEqual(watchdog.check_urls([self.url], 'WATCHDOG_TEST_TOKEN'), [])
            self.assertEqual(watchdog.check_urls([self.url], ''), [f'{self.url} HTTP 403'])
            self.assertEqual(watchdog.check_urls([f'WATCHDOG_TEST_TOKEN@{self.url}'],
                                                 'WATCHDOG_WRONG_TOKEN'), [])
            self.assertEqual(watchdog.check_urls([f'WATCHDOG_WRONG_TOKEN@{self.url}']),
                             [f'{self.url} HTTP 403'])

    def test_missing_env_is_reported_without_request_or_token_leak(self):
        with patch.dict(os.environ, {'WATCHDOG_MISSING_TOKEN': ''}):
            result = watchdog.check_urls([f'WATCHDOG_MISSING_TOKEN@{self.url}'])
        self.assertIn('WATCHDOG_MISSING_TOKEN is missing or empty', result[0])
        self.assertNotIn(self.token, result[0])
        self.assertEqual(self.requests, [])

    def test_authenticated_cross_origin_redirect_does_not_forward_token(self):
        destination = ThreadingHTTPServer(('127.0.0.1', 0), self.handler)
        thread = Thread(target=destination.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(destination.server_close)
        self.addCleanup(destination.shutdown)
        self.server.redirect_url = f'http://127.0.0.1:{destination.server_port}/destination'
        redirect_url = self.url.replace('/healthz', '/redirect')
        self.assertEqual(watchdog.check_urls([f'WATCHDOG_TEST_TOKEN@{redirect_url}']),
                         [f'{redirect_url} HTTP 302'])
        self.assertEqual([path for path, _ in self.requests], ['/redirect'])


class WatchdogStateTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.state = Path(self.temp.name) / 'state.json'
        self.mem = {'mem_total_mb': 8192, 'mem_avail_mb': 4096, 'mem_used_pct': 50.0,
                    'swap_total_mb': 1024, 'swap_used_pct': 0.0}
        self.disks = [{'path': '/', 'used_pct': 50.0, 'free_gb': 20.0}]
        self.remote = []
        self.metrics = []
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(patch.object(watchdog, 'read_meminfo', side_effect=lambda: self.mem.copy()))
        self.stack.enter_context(patch.object(watchdog, 'read_disks', side_effect=lambda _: self.disks))
        self.stack.enter_context(patch.object(watchdog, 'check_remote_hosts',
                                            side_effect=lambda *a, **kw: ([], self.remote)))
        self.stack.enter_context(patch.object(watchdog, 'check_metrics_urls',
                                            side_effect=lambda *a, **kw: ([], self.metrics)))
        self.sender = self.stack.enter_context(patch.object(watchdog, 'send_feishu', return_value=True))
        self.clock = self.stack.enter_context(patch.object(watchdog.time, 'time', return_value=1000.0))

    def run_main(self, *extra, channel='feishu'):
        argv = ['oak_watchdog.py', '--label', 'local', '--state-file', str(self.state),
                '--channel', channel, *extra]
        output = io.StringIO()
        with patch('sys.argv', argv), redirect_stdout(output):
            result = watchdog.main()
        self.assertEqual(result, 0)
        return output.getvalue()

    def save_previous(self, previous):
        self.state.write_text(json.dumps(previous), encoding='utf-8')
        return self.state.read_bytes()

    def test_disk_percent_changes_do_not_bypass_cooldown(self):
        self.disks[0]['used_pct'] = 85.1
        self.run_main()
        previous = self.state.read_bytes()
        self.assertEqual(json.loads(previous)['keys'], ['disk:local:/'])
        self.assertIn('85.1%', self.sender.call_args.args[0])
        self.disks[0]['used_pct'] = 85.2
        self.clock.return_value = 1001.0
        output = self.run_main()
        self.assertIn('suppressed by cooldown', output)
        self.assertIn('85.2%', output)
        self.assertEqual(self.sender.call_count, 1)
        self.assertEqual(self.state.read_bytes(), previous)
        self.clock.return_value = 22601.0
        self.run_main()
        self.assertEqual(self.sender.call_count, 2)
        self.assertIn('85.2%', self.sender.call_args.args[0])

    def test_new_resource_bypasses_cooldown(self):
        self.disks[0]['used_pct'] = 90.0
        self.run_main()
        self.mem['mem_used_pct'] = 95.0
        self.run_main()
        self.assertEqual(self.sender.call_count, 2)
        self.assertEqual(json.loads(self.state.read_text())['keys'], ['disk:local:/', 'mem:local'])

    def test_all_resource_keys_are_stable_across_metric_changes(self):
        self.mem.update(mem_used_pct=92.0, swap_used_pct=88.0)
        self.remote = [('remote', {'mem_pct': 93.0, 'avail_mb': 100, 'swap_pct': 86.0,
                                  'disks': [{'path': '/data', 'used_pct': 90.0, 'free_gb': 5.0}],
                                  'bad_urls': ['http://remote/healthz']})]
        self.metrics = [('metrics', {'mem_pct': 0, 'avail_mb': 100, 'swap_pct': 0,
                                    'disks': [], 'bad_urls': ['container status'],
                                    'bad_url_keys': ['container:metrics:service']})]
        self.run_main()
        expected = ['container:metrics:service', 'disk:remote:/data', 'mem:local', 'mem:remote',
                    'swap:local', 'swap:remote', 'url:remote:http://remote/healthz']
        self.assertEqual(json.loads(self.state.read_text())['keys'], expected)
        self.mem.update(mem_used_pct=92.1, swap_used_pct=88.1)
        self.remote[0][1].update(mem_pct=93.1, swap_pct=86.1)
        self.remote[0][1]['disks'][0]['used_pct'] = 90.1
        self.run_main()
        self.assertEqual(self.sender.call_count, 1)

    def test_recovery_failure_preserves_legacy_and_new_state_then_retries(self):
        for previous in ({'sig': 'legacy alert', 'sent_at': 900},
                         {'keys': ['disk:local:/'], 'sent_at': 900}):
            with self.subTest(previous=previous):
                original = self.save_previous(previous)

                def failed_send(*args, **kwargs):
                    self.assertEqual(self.state.read_bytes(), original)
                    raise RuntimeError('test transport failure')

                self.sender.side_effect = failed_send
                with self.assertRaisesRegex(RuntimeError, 'test transport failure'):
                    self.run_main()
                self.assertEqual(self.state.read_bytes(), original)

                def successful_send(*args, **kwargs):
                    self.assertEqual(self.state.read_bytes(), original)
                    return True

                self.sender.side_effect = successful_send
                self.run_main()
                self.assertIn('系统已恢复正常', self.sender.call_args.args[0])
                self.assertEqual(json.loads(self.state.read_text()), {})
                self.sender.reset_mock()
                self.run_main()
                self.sender.assert_not_called()

    def test_false_send_result_preserves_recovery_state(self):
        original = self.save_previous({'keys': ['mem:local'], 'sent_at': 900})
        self.sender.return_value = False
        with self.assertRaisesRegex(RuntimeError, 'Feishu notification was not sent'):
            self.run_main()
        self.assertEqual(self.state.read_bytes(), original)

    def test_channel_none_recovery_is_successful(self):
        self.save_previous({'keys': ['mem:local'], 'sent_at': 900})
        self.assertIn('系统已恢复正常', self.run_main(channel='none'))
        self.assertEqual(json.loads(self.state.read_text()), {})
        self.sender.assert_not_called()

    def test_always_report_recovery_clears_state_after_notification(self):
        self.save_previous({'sig': 'legacy alert', 'sent_at': 900})
        self.run_main('--always-report')
        self.assertIn('系统已恢复正常', self.sender.call_args.args[0])
        self.assertEqual(json.loads(self.state.read_text()), {})

    def test_test_alert_does_not_clear_pending_recovery(self):
        original = self.save_previous({'keys': ['mem:local'], 'sent_at': 900})
        self.run_main('--test-alert')
        self.assertEqual(self.state.read_bytes(), original)

    def test_cli_bearer_env_and_inline_url_are_passed_to_probe(self):
        with patch.object(watchdog, 'check_urls', return_value=[]) as probe:
            self.run_main('--bearer-env', 'WATCHDOG_TEST_TOKEN', '--urls',
                          'WATCHDOG_OTHER_TOKEN@http://127.0.0.1:8080/healthz')
        self.assertEqual(probe.call_args.args, (['WATCHDOG_OTHER_TOKEN@http://127.0.0.1:8080/healthz'],
                                               'WATCHDOG_TEST_TOKEN'))


class AtomicStateTests(unittest.TestCase):
    def test_replaces_complete_json_from_same_directory_and_removes_temporary_file(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'nested' / 'state.json'
            watchdog.write_state(path, {'keys': ['mem:local'], 'sent_at': 1})
            original = path.read_bytes()
            replacement = {'keys': ['disk:local:/'], 'sent_at': 2}
            real_replace = os.replace

            def inspect_replace(source, destination):
                self.assertEqual(Path(source).parent, path.parent)
                self.assertNotEqual(Path(source), path)
                self.assertEqual(path.read_bytes(), original)
                self.assertEqual(json.loads(Path(source).read_text(encoding='utf-8')), replacement)
                real_replace(source, destination)

            with patch.object(watchdog.os, 'replace', side_effect=inspect_replace) as replace:
                watchdog.write_state(path, replacement)
            replace.assert_called_once()
            self.assertEqual(json.loads(path.read_text()), replacement)
            self.assertEqual(list(path.parent.iterdir()), [path])

    def test_replace_failure_keeps_old_state_and_cleans_temporary_file(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'state.json'
            watchdog.write_state(path, {'keys': ['mem:local'], 'sent_at': 1})
            original = path.read_bytes()
            with patch.object(watchdog.os, 'replace', side_effect=OSError('test replace failure')):
                with self.assertRaisesRegex(OSError, 'test replace failure'):
                    watchdog.write_state(path, {})
            self.assertEqual(path.read_bytes(), original)
            self.assertEqual(list(path.parent.iterdir()), [path])


class ServiceProbeTests(unittest.TestCase):
    def test_null_container_metrics_remains_healthy(self):
        with patch.object(watchdog.urllib.request, 'urlopen') as open_url:
            open_url.return_value.__enter__.return_value.read.return_value = b'{"bad_containers": null}'
            alerts, summaries = watchdog.check_metrics_urls(['metrics|http://metrics/'])
        self.assertEqual(alerts, [])
        self.assertEqual(summaries[0][1]['bad_url_keys'], [])

    def test_systemctl_has_timeout_and_stable_key(self):
        with patch.object(watchdog.subprocess, 'run',
                          return_value=subprocess.CompletedProcess([], 3, stdout='inactive\n')) as run:
            keys = []
            self.assertEqual(watchdog.check_units(['service'], keys=keys, label='local'),
                             ['service=inactive'])
        self.assertEqual(run.call_args.kwargs['timeout'], 5)
        self.assertEqual(keys, ['unit:local:service'])

    def test_systemctl_timeout_is_reported_and_remaining_units_checked(self):
        with patch.object(watchdog.subprocess, 'run', side_effect=[
            subprocess.TimeoutExpired(['systemctl'], 5),
            subprocess.CompletedProcess([], 0, stdout='active\n'),
        ]) as run:
            self.assertEqual(watchdog.check_units(['stuck', 'healthy']), ['stuck=timeout'])
            self.assertEqual(run.call_count, 2)

    def test_remote_and_metrics_failure_keys_do_not_depend_on_exception(self):
        keys = []
        with patch.object(watchdog.subprocess, 'run',
                          return_value=subprocess.CompletedProcess([], 1, stdout='')):
            alerts, _ = watchdog.check_remote_hosts(['remote|host|22|/|'], keys=keys)
        self.assertTrue(alerts)
        self.assertEqual(keys, ['remote:remote:host:22'])
        for error in (TimeoutError(), ValueError()):
            keys = []
            with patch.object(watchdog.urllib.request, 'urlopen', side_effect=error):
                alerts, _ = watchdog.check_metrics_urls(['metrics|http://metrics/'], keys=keys)
            self.assertTrue(alerts)
            self.assertEqual(keys, ['metrics:metrics'])


if __name__ == '__main__':
    unittest.main()
