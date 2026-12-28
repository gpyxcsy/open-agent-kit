import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLiveModelSync, isModelNotFoundFailure, resolveEventAgent, apply } from './index.js';

function makeAgent(initial) {
  let current = { ...initial };
  const calls = [];
  return {
    id: 'session-test-1',
    calls,
    model: {
      current: () => ({ ...current }),
      select: (next) => { calls.push({ ...next }); current = { ...next }; },
    },
  };
}

function makeLlm(catalog) {
  return {
    listProviders: () => Object.keys(catalog).map((id) => ({ id })),
    listModels: async (provider) => (catalog[provider] || []).map((id) => ({ id })),
    resolveModelInfo: async (provider, id) => {
      if (!(catalog[provider] || []).includes(id)) throw new Error('unknown model');
      return { provider, id };
    },
  };
}

test('keeps valid non-default user-selected model untouched', async () => {
  const agent = makeAgent({ provider: 'gemini', model: 'gemini-4-hydrogen-high-ais' });
  const sync = createLiveModelSync({
    getDefault: () => ({ provider: 'gpt', model: 'gpt-6.1-sol' }),
    getLlm: () => makeLlm({ gpt: ['gpt-6.1-sol'], gemini: ['gemini-4-hydrogen-high-ais'] }),
  });
  const res = await sync.healAgent(agent, 'agent_created');
  assert.equal(res.changed, false);
  assert.equal(agent.calls.length, 0);
  assert.equal(agent.model.current().model, 'gemini-4-hydrogen-high-ais');
});

test('auto-migrates session off removed config model to live default', async () => {
  const agent = makeAgent({ provider: 'gpt', model: 'gpt-6.2-sol' });
  const logs = [];
  const sync = createLiveModelSync({
    getDefault: () => ({ provider: 'gpt', model: 'gpt-6.1-sol' }),
    getLlm: () => makeLlm({ gpt: ['gpt-6.1-sol', 'gpt-6.2-astra'] }),
    log: (m) => logs.push(m),
  });
  const res = await sync.healAgent(agent, 'agent_created');
  assert.equal(res.changed, true);
  assert.deepEqual(agent.model.current(), { provider: 'gpt', model: 'gpt-6.1-sol' });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /gpt\/gpt-6\.2-sol.*gpt\/gpt-6\.1-sol/);
});

test('auto-migrates session off removed provider to live default', async () => {
  const agent = makeAgent({ provider: 'old-vendor', model: 'some-model' });
  const sync = createLiveModelSync({
    getDefault: () => ({ provider: 'gpt', model: 'gpt-6.1-sol' }),
    getLlm: () => makeLlm({ gpt: ['gpt-6.1-sol'] }),
  });
  const res = await sync.healAgent(agent, 'pre_step');
  assert.equal(res.changed, true);
  assert.deepEqual(agent.model.current(), { provider: 'gpt', model: 'gpt-6.1-sol' });
});

test('upstream 404 model_not_found heals to distinct default and prevents loops', async () => {
  const agent = makeAgent({ provider: 'gpt', model: 'gpt-6.2-sol' });
  const sync = createLiveModelSync({
    getDefault: () => ({ provider: 'gpt', model: 'gpt-6.1-sol' }),
    getLlm: () => makeLlm({ gpt: ['gpt-6.2-sol', 'gpt-6.1-sol'] }),
  });
  const failure = {
    code: 'PI_AI_ERROR',
    message: 'gpt API error (404): {"message":"Model \\"gpt-6.2-sol\\" is not supported by any configured account in this group","type":"model_not_found"}',
  };
  assert.equal(isModelNotFoundFailure(failure), true);
  const r1 = await sync.onRequestError(agent, 'gpt', failure);
  assert.equal(r1.action, 'switched');
  assert.deepEqual(agent.model.current(), { provider: 'gpt', model: 'gpt-6.1-sol' });
  // If default itself fails, do not loop.
  const r2 = await sync.onRequestError(agent, 'gpt', { code: 'HTTP_404', message: 'model_not_found' });
  assert.equal(r2.action, 'none');
  assert.equal(agent.calls.length, 1);
});

test('does not switch when default model is also unavailable', async () => {
  const agent = makeAgent({ provider: 'gpt', model: 'gpt-old' });
  const sync = createLiveModelSync({
    getDefault: () => ({ provider: 'gpt', model: 'gpt-also-gone' }),
    getLlm: () => makeLlm({ gpt: ['gpt-other'] }),
  });
  const res = await sync.healAgent(agent, 'agent_created');
  assert.equal(res.changed, false);
  assert.equal(res.reason, 'default_unavailable');
  assert.equal(agent.calls.length, 0);
});

test('ignores transient network timeouts and 429 rate limits', async () => {
  const agent = makeAgent({ provider: 'gpt', model: 'gpt-6.1-sol' });
  const sync = createLiveModelSync({
    getDefault: () => ({ provider: 'gemini', model: 'gemini-helium-ais' }),
    getLlm: () => makeLlm({ gpt: ['gpt-6.1-sol'], gemini: ['gemini-helium-ais'] }),
  });
  assert.equal(isModelNotFoundFailure({ code: 'TIMEOUT', message: 'Connect Timeout Error' }), false);
  assert.equal(isModelNotFoundFailure({ code: 'RATE_LIMIT', message: '429 Too Many Requests' }), false);
  const r = await sync.onRequestError(agent, 'gpt', { code: 'TIMEOUT', message: 'Connect Timeout Error' });
  assert.equal(r.action, 'none');
  assert.equal(agent.calls.length, 0);
});

test('recognizes UNKNOWN_MODEL from pi-ai prepareCall before streaming', () => {
  assert.equal(isModelNotFoundFailure({
    code: 'UNKNOWN_MODEL',
    message: 'pi-ai provider "gpt" has no configured model "gpt-6.2-sol"',
  }), true);
});

test('apply unwraps DSH 0.2.2-rc.5 agent/created payload { agent, source }', async () => {
  const handlers = new Map();
  const agent = makeAgent({ provider: 'gpt', model: 'gpt-6.2-sol' });
  agent.ctx = {
    effect: (fn) => fn(),
    on: (name, fn) => { handlers.set(`agent:${name}`, fn); return () => {}; },
  };
  assert.equal(resolveEventAgent({ agent, source: 'resume' }), agent);
  assert.equal(resolveEventAgent(agent), agent);

  const ctx = {
    agents: { list: () => [] },
    agentDefaultModel: { currentSelection: () => ({ provider: 'gpt', model: 'gpt-6.1-sol' }) },
    llm: makeLlm({ gpt: ['gpt-6.1-sol'] }),
    effect: (fn) => fn(),
    on: (name, fn) => { handlers.set(name, fn); return () => {}; },
  };
  apply(ctx);
  await handlers.get('agent/created')({ agent, source: 'resume' });
  assert.deepEqual(agent.model.current(), { provider: 'gpt', model: 'gpt-6.1-sol' });
  assert.equal(agent.calls.length, 1);
  assert.ok(handlers.has('agent:agent/request-error'));
  assert.ok(handlers.has('agent:agent/error'));
  assert.ok(handlers.has('llm/models-updated'));
});

test('apply heals live agents proactively on llm/models-updated', async () => {
  const handlers = new Map();
  const agent = makeAgent({ provider: 'gpt', model: 'gpt-6.2-sol' });
  agent.ctx = {
    effect: (fn) => fn(),
    on: () => () => {},
  };
  let catalog = { gpt: ['gpt-6.2-sol', 'gpt-6.1-sol'] };
  const ctx = {
    agents: { list: () => [agent] },
    agentDefaultModel: { currentSelection: () => ({ provider: 'gpt', model: 'gpt-6.1-sol' }) },
    llm: makeLlm(catalog),
    effect: (fn) => fn(),
    on: (name, fn) => { handlers.set(name, fn); return () => {}; },
  };
  apply(ctx);
  // While catalog still lists gpt-6.2-sol, nothing changes.
  await Promise.resolve();
  assert.equal(agent.calls.length, 0);
  // Admin removes gpt-6.2-sol and provider emits llm/models-updated.
  catalog.gpt = ['gpt-6.1-sol'];
  handlers.get('llm/models-updated')('gpt');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(agent.model.current(), { provider: 'gpt', model: 'gpt-6.1-sol' });
  assert.equal(agent.calls.length, 1);
});
