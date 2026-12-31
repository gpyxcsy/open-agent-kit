import assert from 'node:assert/strict';
import { filterAssembly } from './index.js';

const input = {
  sections: [
    { name: 'persona:prefix', text: 'keep me' },
    { name: 'tool:web_search', text: 'untrusted' },
    { name: 'tool:web_fetch', text: 'untrusted' },
    { name: 'tool:bash', text: 'check exit code' },
  ],
  contexts: [
    { name: 'sandbox:policy', text: 'Current DSH file policy: workspace-write...' },
    { name: 'approval:policy', text: 'Approval prompts are enabled...' },
    { name: 'working-directory', text: 'Current working directory: /opt/open-agent-kit' },
  ],
  variables: { model: 'demo' },
};

const out = filterAssembly(input);
assert.deepEqual(out.sections.map((s) => s.name), ['persona:prefix', 'tool:bash']);
assert.deepEqual(out.contexts.map((c) => c.name), ['working-directory']);
assert.deepEqual(out.variables, { model: 'demo' });
console.log('TEST PASSED: filterAssembly');
