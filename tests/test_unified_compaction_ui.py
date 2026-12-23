"""Unit tests for the unified DSH compaction UI/API/YAML sync contract."""
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from admin_panel.app import create_app
from admin_panel.channel_hub import update_compaction_yaml
from admin_panel.config_store import ConfigStore


class UnifiedCompactionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.store = ConfigStore(self.root / 'config.sqlite')
        self.token = 'test-admin-token-123456'
        self.auth = {'Authorization': f'Bearer {self.token}'}
        self.app = create_app(store=self.store, admin_token=self.token)
        self.client = TestClient(self.app)

    def tearDown(self):
        self.tmp.cleanup()

    def test_config_store_validation_and_partial_merge(self):
        cfg = self.store.get_config()
        self.assertEqual(cfg['compaction_max_tokens'], 4096)
        self.assertEqual(cfg['compaction_summarization_provider'], '')
        self.assertEqual(cfg['compaction_summarization_model'], '')

        # Half-configured provider/model pair must be rejected.
        with self.assertRaises(ValueError):
            self.store.update_config({'compaction_summarization_provider': 'vibeai'})
        with self.assertRaises(ValueError):
            self.store.update_config({'compaction_summarization_model': 'gpt-6.2-sol'})

        # Invalid characters (spaces, newlines, YAML injection) rejected.
        for bad in (
            {'compaction_summarization_provider': 'vibeai bad', 'compaction_summarization_model': 'gpt-6.2-sol'},
            {'compaction_summarization_provider': 'vibeai', 'compaction_summarization_model': 'gpt-6.2\nfoo: bar'},
            {'compaction_max_tokens': 256},
            {'compaction_max_tokens': 40000},
            {'compaction_max_tokens': '4096'},
            {'compaction_threshold_ratio': 0.2, 'compaction_retain_ratio': 0.2},
        ):
            with self.assertRaises(ValueError, msg=str(bad)):
                self.store.update_config(bad)

        # Valid pair persists, then clearing one alone fails partial merge.
        saved = self.store.update_config({
            'compaction_threshold_ratio': 0.25,
            'compaction_retain_ratio': 0.08,
            'compaction_max_tokens': 4096,
            'compaction_summarization_provider': 'vibeai',
            'compaction_summarization_model': 'gpt-6.2-sol',
        })
        self.assertEqual(saved['compaction_summarization_provider'], 'vibeai')
        self.assertEqual(saved['compaction_summarization_model'], 'gpt-6.2-sol')
        with self.assertRaises(ValueError):
            self.store.update_config({'compaction_summarization_provider': ''})

        # Reopening keeps values; clearing both restores follow-main-model mode.
        reopened = ConfigStore(self.root / 'config.sqlite')
        self.assertEqual(reopened.get_config()['compaction_summarization_model'], 'gpt-6.2-sol')
        cleared = reopened.update_config({
            'compaction_summarization_provider': '',
            'compaction_summarization_model': '',
        })
        self.assertEqual(cleared['compaction_summarization_provider'], '')
        self.assertEqual(cleared['compaction_summarization_model'], '')

    def test_update_compaction_yaml_preserves_js_tags_and_updates_all_formats(self):
        # 1. Nested cordis:group block (Tieba web.patch.yml shape)
        web_yaml = (
            "- id: preset-standard\n"
            "  config:\n"
            "    plugins:\n"
            "      - id: compaction\n"
            "        name: cordis:group\n"
            "        config:\n"
            "          - id: compaction-basic\n"
            "            name: '@deepseek-ai/dsh-compaction-basic'\n"
            "            config:\n"
            "              auto: true\n"
            "              thresholdRatio: 0.25\n"
            "              retainRatio: 0.08\n"
            "              headroomTokens: 16384\n"
            "              maxTokens: 4096\n"
            "      - id: persona\n"
            "        name: '@deepseek-ai/dsh-persona'\n"
        )
        out, changed, blocks = update_compaction_yaml(
            web_yaml,
            threshold_ratio=0.3,
            retain_ratio=0.06,
            max_tokens=8192,
            summarization_provider='vibeai',
            summarization_model='gpt-6.2-sol',
        )
        self.assertTrue(changed)
        self.assertEqual(blocks, 1)
        self.assertIn('auto: true\n', out)
        self.assertIn('headroomTokens: 16384\n', out)
        self.assertIn('thresholdRatio: 0.3\n', out)
        self.assertIn('retainRatio: 0.06\n', out)
        self.assertIn('maxTokens: 8192\n', out)
        self.assertIn('summarizationProvider: vibeai\n', out)
        self.assertIn('summarizationModel: gpt-6.2-sol\n', out)
        # Idempotent on second call
        out2, changed2, blocks2 = update_compaction_yaml(
            out,
            threshold_ratio=0.3,
            retain_ratio=0.06,
            max_tokens=8192,
            summarization_provider='vibeai',
            summarization_model='gpt-6.2-sol',
        )
        self.assertFalse(changed2)
        self.assertEqual(blocks2, 1)
        self.assertEqual(out2, out)

        # Clearing route removes provider/model lines cleanly
        out3, changed3, _ = update_compaction_yaml(
            out,
            threshold_ratio=0.3,
            retain_ratio=0.06,
            max_tokens=8192,
            summarization_provider='',
            summarization_model='',
        )
        self.assertTrue(changed3)
        self.assertNotIn('summarizationProvider', out3)
        self.assertNotIn('summarizationModel', out3)

        # 2. Inline flow mapping (bundle presets shape)
        flow_yaml = (
            "plugins:\n"
            "  - id: compaction-basic\n"
            "    name: '@deepseek-ai/dsh-compaction-basic'\n"
            "    config: { thresholdRatio: 0.3, retainRatio: 0.08 }\n"
            "  - id: tool-result-pruner\n"
        )
        f_out, f_changed, f_blocks = update_compaction_yaml(
            flow_yaml,
            threshold_ratio=0.25,
            retain_ratio=0.08,
            max_tokens=4096,
            summarization_provider='vibeai',
            summarization_model='gpt-6.2-sol',
        )
        self.assertTrue(f_changed)
        self.assertEqual(f_blocks, 1)
        self.assertIn(
            'config: { thresholdRatio: 0.25, retainRatio: 0.08, maxTokens: 4096, '
            'summarizationProvider: vibeai, summarizationModel: gpt-6.2-sol }',
            f_out,
        )
        f_cleared, _, _ = update_compaction_yaml(
            f_out,
            threshold_ratio=0.25,
            retain_ratio=0.08,
            max_tokens=4096,
            summarization_provider='',
            summarization_model='',
        )
        self.assertNotIn('summarizationProvider', f_cleared)
        self.assertNotIn('summarizationModel', f_cleared)

        # 3. Multiple presets + !!js tags preserved verbatim
        multi_yaml = (
            "- id: agent-default-model\n"
            "  config:\n"
            "    provider: !!js \"(() => 'gemini')()\"\n"
            "- id: preset-a\n"
            "  plugins:\n"
            "    - id: compaction-basic\n"
            "      name: '@deepseek-ai/dsh-compaction-basic'\n"
            "      config:\n"
            "        thresholdRatio: 0.29\n"
            "        retainRatio: 0.08\n"
            "- id: preset-b\n"
            "  plugins:\n"
            "    - id: compaction-basic\n"
            "      name: '@deepseek-ai/dsh-compaction-basic'\n"
            "      config:\n"
            "        thresholdRatio: 0.29\n"
            "        retainRatio: 0.08\n"
        )
        m_out, m_changed, m_blocks = update_compaction_yaml(
            multi_yaml,
            threshold_ratio=0.25,
            retain_ratio=0.08,
            max_tokens=4096,
            summarization_provider='vibeai',
            summarization_model='gpt-6.2-sol',
        )
        self.assertTrue(m_changed)
        self.assertEqual(m_blocks, 2)
        self.assertIn('provider: !!js "(() => \'gemini\')()"', m_out)
        self.assertEqual(m_out.count('summarizationModel: gpt-6.2-sol'), 2)

        # 4. Bare `- id: compaction-basic` override (Tieba headless cordis.patch.yml shape)
        override_yaml = (
            "- id: tool-jobs\n"
            "  disabled: true\n"
            "- id: compaction-basic\n"
            "  config:\n"
            "    thresholdRatio: 0.25\n"
            "    headroomTokens: 16384\n"
            "    retainRatio: 0.08\n"
            "    maxTokens: 4096\n"
            "    summarizationProvider: vibeai\n"
            "    summarizationModel: gpt-6.2-sol\n"
        )
        o_out, o_changed, o_blocks = update_compaction_yaml(
            override_yaml,
            threshold_ratio=0.3,
            retain_ratio=0.06,
            max_tokens=8192,
            summarization_provider='vibeai',
            summarization_model='gpt-6.3-astra',
        )
        self.assertTrue(o_changed)
        self.assertEqual(o_blocks, 1)
        self.assertIn('thresholdRatio: 0.3\n', o_out)
        self.assertIn('retainRatio: 0.06\n', o_out)
        self.assertIn('headroomTokens: 16384\n', o_out)
        self.assertIn('maxTokens: 8192\n', o_out)
        self.assertIn('summarizationModel: gpt-6.3-astra\n', o_out)

    def test_api_syncs_multiple_files_and_reports_details(self):
        self.assertEqual(self.client.get('/api/channels/compaction').status_code, 403)
        f1 = self.root / 'qq.patch.yml'
        f2 = self.root / 'tieba.patch.yml'
        f1.write_text(
            "  - id: compaction-basic\n"
            "    name: '@deepseek-ai/dsh-compaction-basic'\n"
            "    config:\n"
            "      thresholdRatio: 0.29\n"
            "      retainRatio: 0.08\n",
            encoding='utf-8',
        )
        f2.write_text(
            "  - id: compaction-basic\n"
            "    name: '@deepseek-ai/dsh-compaction-basic'\n"
            "    config: { thresholdRatio: 0.3, retainRatio: 0.08 }\n",
            encoding='utf-8',
        )
        missing = self.root / 'missing.patch.yml'
        with patch.dict(os.environ, {'OAK_COMPACTION_PATCH_FILES': os.pathsep.join([str(f1), str(f2), str(missing)])}):
            bad = self.client.put('/api/channels/compaction', headers=self.auth, json={
                'compaction_summarization_provider': 'vibeai',
            })
            self.assertEqual(bad.status_code, 422)

            resp = self.client.put('/api/channels/compaction', headers=self.auth, json={
                'compaction_threshold_ratio': 0.25,
                'compaction_retain_ratio': 0.08,
                'compaction_max_tokens': 4096,
                'compaction_summarization_provider': 'vibeai',
                'compaction_summarization_model': 'gpt-6.2-sol',
                'compaction_sync_archive': True,
            })
            self.assertEqual(resp.status_code, 200)
            body = resp.json()
            self.assertTrue(body['patch_synced'])
            self.assertEqual(body['patch_files_updated'], 2)
            self.assertEqual(body['restart_services'], ['oak-dsh', 'oak-tieba'])
            self.assertEqual(len(body['patch_details']), 3)
            self.assertFalse(body['patch_details'][2]['exists'])
            self.assertIn('summarizationModel: gpt-6.2-sol', f1.read_text(encoding='utf-8'))
            self.assertIn('summarizationModel: gpt-6.2-sol', f2.read_text(encoding='utf-8'))

            meta = self.client.get('/api/channels/meta', headers=self.auth).json()
            self.assertEqual(meta['compaction']['compaction_summarization_model'], 'gpt-6.2-sol')
            self.assertEqual(len(meta['compaction']['patch_files']), 3)

    def test_disabled_system_control_disables_restart_buttons(self):
        html = Path('admin_panel/static/channels.html').read_text(encoding='utf-8')
        function = html.split('async function loadServices() {', 1)[1].split('\nasync function refresh()', 1)[0]
        script = """
const assert = require('node:assert/strict');
const nodes = Object.fromEntries(['service-strip', 'service-control-note', 'restart-dsh-btn', 'restart-tieba-btn']
  .map(id => [id, {}]));
const $ = id => nodes[id];
const api = async () => ({ enabled: false, services: [] });
""" + 'async function loadServices() {' + function + """
loadServices().then(() => {
  assert.equal(nodes['service-strip'].hidden, true);
  assert.equal(nodes['restart-dsh-btn'].disabled, true);
  assert.equal(nodes['restart-tieba-btn'].disabled, true);
  assert.equal(nodes['service-control-note'].hidden, false);
  assert.match(nodes['service-control-note'].textContent, /宿主机/);
}).catch(error => { console.error(error); process.exitCode = 1; });
"""
        result = subprocess.run(['node', '-e', script], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_channels_html_controls_and_inline_script_syntax(self):
        html = Path('admin_panel/static/channels.html').read_text(encoding='utf-8')
        for marker in (
            'id="c-thresh"', 'id="c-retain"', 'id="c-max-tokens"',
            'id="c-sum-provider"', 'id="c-sum-model"', 'id="c-sync"',
            'id="c-patch-files"', 'id="restart-dsh-btn"', 'id="restart-tieba-btn"',
            'compaction_max_tokens', 'compaction_summarization_provider', 'compaction_summarization_model',
            'id="m-id-select"', 'id="m-fetch-models"', "call('list-models'",
        ):
            self.assertIn(marker, html)
        scripts = re.findall(r'<script>(.*?)</script>', html, re.S)
        self.assertTrue(scripts)
        with tempfile.NamedTemporaryFile('w', suffix='.js', delete=False, encoding='utf-8') as f:
            f.write(scripts[-1])
            script_path = Path(f.name)
        try:
            proc = subprocess.run(['node', '--check', str(script_path)], capture_output=True, text=True)
            self.assertEqual(proc.returncode, 0, proc.stderr)
        finally:
            script_path.unlink(missing_ok=True)


if __name__ == '__main__':
    unittest.main()
