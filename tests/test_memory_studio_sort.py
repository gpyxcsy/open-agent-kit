"""Static and executable checks for Memory Studio time sorting."""
from pathlib import Path
import re
import shutil
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[1]
HTML = ROOT / 'admin_panel' / 'static' / 'memory_studio.html'


class MemoryStudioSortTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.html = HTML.read_text(encoding='utf-8')
        cls.node = shutil.which('node')
        if not cls.node:
            raise RuntimeError('Node.js is required to validate Memory Studio sorting')

    def run_node(self, script, *arguments):
        result = subprocess.run(
            [self.node, *arguments], input=script, encoding='utf-8',
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_sort_options_and_date_hint(self):
        select = re.search(r'<select id="sort"[^>]*>(.*?)</select>', self.html, re.S).group(1)
        options = dict(re.findall(r'<option value="([^"]+)">(.*?)</option>', select))
        self.assertEqual(options, {
            'score_desc': '保留分从高到低',
            'score_asc': '保留分从低到高',
            'stability_desc': '半衰期从长到短',
            'created_desc': '创建时间从新到旧',
            'created_asc': '创建时间从旧到新',
            'recent': '最近访问从新到旧',
            'access_asc': '最近访问从旧到新',
        })
        self.assertIn("node('small', `创建 ${dates[0].slice(0, 10)}`)", self.html)
        self.assertIn('dateHint.title = `创建 ${dates[0]}\\n最近访问 ${dates[1]}`', self.html)
        self.assertIn('content.append(dateHint)', self.html)

    def test_inline_script_node_check(self):
        scripts = re.findall(r'<script\b[^>]*>(.*?)</script>', self.html, re.S)
        self.assertTrue(scripts)
        for script in scripts:
            self.run_node(script, '--check')

    def test_sorting_normal_missing_invalid_and_tied_timestamps(self):
        logic = re.search(
            r'function sortTimestamp\(value\).*?(?=function renderTable\()',
            self.html, re.S,
        ).group(0)
        self.run_node(logic + r'''
const assert = require('node:assert/strict');
const controls = {
  keyword: { value: '' }, 'state-filter': { value: '' }, sort: { value: '' }
};
const $ = id => controls[id];
let rows = [];
const currentRows = () => rows;
const make = (id, created, accessed) => ({
  memory_id: id, created_at: created, last_accessed_at: accessed,
  retention_score: 1, stability_days: 30, health_state: 'healthy',
  content: 'memory', zone: 'public', source_type: 'manual'
});
const older = '2026-01-01T00:00:00Z';
const newer = '2026-02-01T00:00:00Z';
const cases = [
  {
    rows: [make('c', newer, older), make('b', older, newer), make('a', older, newer)],
    expected: {
      created_desc: ['c', 'a', 'b'], created_asc: ['a', 'b', 'c'],
      recent: ['a', 'b', 'c'], access_asc: ['c', 'a', 'b']
    }
  },
  {
    rows: [make('z', newer, newer), make('d', null, null), make('c', '', ''),
      make('b', 'invalid', 'invalid'), make('a', undefined, undefined),
      make('e', '1970-01-01T00:00:00Z', '1970-01-01T00:00:00Z')],
    expected: {
      created_desc: ['z', 'a', 'b', 'c', 'd', 'e'],
      created_asc: ['a', 'b', 'c', 'd', 'e', 'z'],
      recent: ['z', 'a', 'b', 'c', 'd', 'e'],
      access_asc: ['a', 'b', 'c', 'd', 'e', 'z']
    }
  }
];
for (const value of [undefined, null, '', 'invalid']) {
  assert.equal(sortTimestamp(value), 0);
}
assert.equal(sortTimestamp('1969-12-31T23:59:59Z'), -1000);
assert.equal(sortTimestamp('2026-01-01T08:00:00+08:00'), Date.parse(older));
for (const test of cases) {
  for (const input of [test.rows, [...test.rows].reverse()]) {
    rows = input;
    for (const [sort, expected] of Object.entries(test.expected)) {
      controls.sort.value = sort;
      assert.deepEqual(filteredRows().map(row => row.memory_id), expected, sort);
      assert.deepEqual(rows, input, 'filtering must preserve source order');
    }
    for (const sort of ['score_desc', 'score_asc', 'stability_desc']) {
      controls.sort.value = sort;
      assert.deepEqual(filteredRows().map(row => row.memory_id),
        rows.map(row => row.memory_id).sort((a, b) => a.localeCompare(b)), sort);
    }
  }
}
rows = cases[0].rows;
controls.sort.value = 'created_desc';
controls.keyword.value = 'b';
rows = rows.map(row => ({ ...row, zone: 'zone' }));
assert.deepEqual(filteredRows().map(row => row.memory_id), ['b']);
controls.keyword.value = '';
controls['state-filter'].value = 'at_risk';
assert.deepEqual(filteredRows(), []);
''')


if __name__ == '__main__':
    unittest.main()
