#!/usr/bin/env node
/** Isolated REAL-model smoke. No sessions store, bot, loader, or live log opens.
 *
 * Run on VM135 with an explicit service EnvironmentFile (KEY=VALUE only):
 * sudo node dsh_compaction_near_reset_smoke.mjs --env-file /path/to/service.env \
 *   --base-url-env OPENAI_BASE_URL --api-key-env OPENAI_API_KEY \
 *   --model MODEL --context-window 131072 --allow-real-call
 *
 * Secrets never enter argv/report. Only synthetic text is sent to the model.
 * Uses installed Session, TokenMeter.measure, BasicCompactionEngine.summarize,
 * real BlockAssembler, and real HTTP provider; not a mocked summarizer.
 * Requires an OpenAI-compatible chat/completions endpoint.
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const args = new Map();
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === '--allow-real-call') args.set(arg, true);
  else if (arg.startsWith('--') && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) args.set(arg, process.argv[++i]);
  else throw Error('Invalid argument; use documented --name value options.');
}
const required = name => { const value = args.get(name); if (!value) throw Error(`Required option: ${name}`); return value; };
const sha = data => createHash('sha256').update(data).digest('hex');
let stage = 'arguments';
const main = async () => {
  if (!args.get('--allow-real-call')) throw Error('Explicit --allow-real-call is required; this smoke incurs one model request.');
  stage = 'read-environment';
  const values = { ...process.env };
  if (args.has('--env-file')) {
    // Parse only literal assignments; never evaluate a shell file.
    for (const line of fs.readFileSync(args.get('--env-file'), 'utf8').split(/\r?\n/)) {
      const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
      if (!match) continue;
      let value = match[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      values[match[1]] = value;
    }
  }
  let servicePid = args.get('--service-pid');
  if (args.has('--service')) {
    const service = String(args.get('--service'));
    assert.match(service, /^[A-Za-z0-9_.@-]+$/);
    servicePid = execFileSync('systemctl', ['show', service, '--property=MainPID', '--value'], { encoding: 'utf8' }).trim();
  }
  if (servicePid) {
    assert.match(String(servicePid), /^[1-9][0-9]*$/);
    // Descendants inherit service credentials but may load an additional env
    // file. Never log these bytes, process arguments, or endpoint values.
    const pending = [String(servicePid)], visited = new Set();
    while (pending.length) {
      const pid = pending.shift();
      if (visited.has(pid)) continue;
      visited.add(pid);
      assert.ok(visited.size <= 128, 'unexpectedly large service process tree');
      for (const entry of fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
        const equals = entry.indexOf('=');
        if (equals > 0) values[entry.slice(0, equals)] = entry.slice(equals + 1);
      }
      const children = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim();
      if (children) pending.push(...children.split(/\s+/));
    }
  }
  const install = args.get('--install-dir') ?? '/usr/local/lib/node_modules/@deepseek-ai/dsh';
  const require = createRequire(path.join(install, 'package.json'));
  const load = async name => import(pathToFileURL(require.resolve(name)).href);
  let route;
  stage = 'read-provider-config';
  if (args.has('--provider-config')) {
    const yaml = require('yaml');
    const config = yaml.parse(fs.readFileSync(args.get('--provider-config'), 'utf8'));
    const provider = args.get('--provider') ?? 'vibeai';
    const found = [];
    const walk = node => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (node && typeof node === 'object') {
        if (node.providers?.[provider]) found.push(node.providers[provider]);
        for (const value of Object.values(node)) walk(value);
      }
    };
    walk(config);
    assert.equal(found.length, 1, 'provider route must be unique');
    route = found[0];
    assert.equal(route.api, 'openai-completions', 'smoke transport must match configured provider protocol');
  }
  const credentialRef = args.get('--api-key-env') ?? route?.apiKeyEnv ?? 'OPENAI_API_KEY';
  if (args.has('--credentials-file') && !values[credentialRef]) {
    const yaml = require('yaml');
    const credentials = yaml.parse(fs.readFileSync(args.get('--credentials-file'), 'utf8'));
    const hit = credentials.refs?.[credentialRef];
    const secret = typeof hit === 'string' ? hit : hit?.value;
    if (typeof secret === 'string') values[credentialRef] = secret;
  }
  const apiKey = values[credentialRef];
  const baseUrl = route?.baseURL ?? values[args.get('--base-url-env') ?? 'OPENAI_BASE_URL'];
  if (!apiKey?.trim() || !baseUrl) throw Error('Missing named credential/base URL environment values.');
  const endpoint = new URL(baseUrl.replace(/\/$/, '') + '/chat/completions');
  if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw Error('Invalid API endpoint.');
  const model = required('--model');
  if (route?.models) assert.ok(route.models.some(item => item.id === model), 'model must exist in selected provider config');
  const contextWindow = Number(required('--context-window'));
  assert.ok(Number.isSafeInteger(contextWindow) && contextWindow >= 16384 && contextWindow <= 1048576, 'context window must be explicitly verified, not discovered or guessed');
  stage = 'load-installed-packages';
  const [{ Session, SessionId }, { TokenMeter }, { BasicCompactionEngine }, llm] = await Promise.all([
    load('@deepseek-ai/dsh-session'), load('@deepseek-ai/dsh-token-meter'), load('@deepseek-ai/dsh-compaction-basic'), load('@deepseek-ai/dsh-llm')
  ]);
  const engineSource = fs.readFileSync(require.resolve('@deepseek-ai/dsh-compaction-basic'), 'utf8');
  assert.ok(engineSource.includes('oak-compaction-near-reset-v2'), 'installed near-reset v2 marker required');
  stage = 'create-detached-session';
  const session = Session.create(SessionId(randomUUID()));
  const provider = 'isolated-smoke';
  const outputReserve = 4096;
  const header = { config: { provider, model, maxTokens: outputReserve } };
  session.append('turn/start', { turn: 1 });
  session.append('system/message', { turn: 1, step: 0, message: llm.createSystemMessage('Synthetic compaction verification only. Never send messages or perform actions. Preserve the current synthetic task and exact sentinel.') }, { surfaceOp: 'append' });
  session.append('request/header', { header, reason: 'initial' });
  // Real TokenMeter instance methods, using its supported lazy replay path on a
  // detached Session. No service registration or live sessionProjections access.
  stage = 'initialize-real-meter';
  const meter = Object.create(TokenMeter.prototype);
  meter.states = new WeakMap();
  meter.ctx = { get: () => undefined };
  const sentinel = 'OAK_NEAR_RESET_SENTINEL_135';
  let index = 0;
  const targetBefore = Math.floor(contextWindow * .67);
  stage = 'build-synthetic-history';
  while (meter.measure(session).totalTokens < targetBefore) {
    const body = `Synthetic archive ${index++}. Task: test a lossless durable checkpoint. Constraint: do not contact bots, QQ, Tieba, or real users. Current objective: retain ${sentinel}. Archive line: validated generated engineering fixture; no private data.\n`.repeat(18);
    session.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: body }], source: { type: 'human' } }), { surfaceOp: 'append' });
  }
  const tail = session.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: `Latest task: finish isolated verification; preserve ${sentinel}. Next action: report measurements only.` }], source: { type: 'human' } }), { surfaceOp: 'append' });
  const before = meter.measure(session);
  const originals = session.snapshotEvents();
  const originalHash = sha(JSON.stringify(originals));
  const originalTail = JSON.stringify(session.eventAt(tail.seq));
  const engine = Object.create(BasicCompactionEngine.prototype);
  engine.config = { thresholdRatio: .6, retainTokens: Math.floor(contextWindow * .3), headroomTokens: 2048, maxTokens: 8192, compactionRetries: 1, maxOverflowRetries: 1, summarizationProvider: '', summarizationModel: '', modelPolicies: [], auto: false };
  engine.noProgressRegions = new WeakMap();
  const metrics = { calls: 0 };
  const info = { provider, model, context: { contextWindow }, defaultMaxTokens: 8192 };
  const logger = { info: () => {}, warn: () => {} };
  engine.ctx = { tokenMeter: meter, logger, get: () => undefined, waterfall: () => false, llm: {
    resolveModelInfo: async () => info,
    stream: async function* (options) {
      metrics.calls++;
      assert.equal(metrics.calls, 1, 'smoke permits exactly one provider call');
      metrics.maxTokens = options.maxTokens;
      assert.ok(options.maxTokens <= 4096 && options.maxTokens >= 256);
      const messages = options.messages.map(message => ({ role: message.role, content: message.content.map(block => { assert.equal(block.type, 'text'); return block.text; }).join('\n') }));
      assert.match(messages.at(-1).content, /concise engineering checkpoint/);
      stage = 'real-provider-http';
      const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey.trim()}`, ...llm.attributionHeaders?.() }, body: JSON.stringify({ model, messages, max_tokens: options.maxTokens, stream: false, temperature: 0 }), signal: AbortSignal.timeout(180000) });
      if (!response.ok) throw Error(`Real model HTTP status ${response.status}; body intentionally not logged`);
      const result = await response.json();
      const choice = result.choices?.[0];
      if (!choice || choice.finish_reason !== 'stop' || typeof choice.message?.content !== 'string') throw Error('Real model did not return a complete text checkpoint; response intentionally not logged');
      const text = choice.message.content;
      metrics.providerUsage = result.usage;
      metrics.summaryContainsSentinel = text.includes(sentinel);
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  } };
  const agent = { session, options: { provider, model } };
  stage = 'engine-compact-pressure';
  await engine.compactPressure(agent, header, AbortSignal.timeout(200000), false);
  stage = 'verify-real-checkpoint';
  const after = meter.measure(session);
  const events = session.snapshotEvents();
  const summaries = events.filter(event => event.type === 'compaction/summary');
  assert.equal(metrics.calls, 1);
  assert.equal(summaries.length, 1);
  assert.equal(events.filter(event => event.type === 'compaction/start').length, 1);
  assert.equal(events.filter(event => event.type === 'compaction/end').length, 1);
  assert.equal(sha(JSON.stringify(events.slice(0, originals.length))), originalHash, 'all original durable events must remain byte-equivalent');
  assert.equal(JSON.stringify(session.eventAt(tail.seq)), originalTail, 'latest raw input retained');
  assert.ok(session.surface.nodes.includes(tail.seq));
  assert.ok(after.totalTokens < before.totalTokens * .4, 'near-reset must materially reduce, not just dip below trigger');
  const selected = new Set(summaries[0].data.shadowedSeqs);
  const retainedTailTokens = before.nodes.filter((node, position) => position > 0 && !selected.has(node.seq)).reduce((sum, node) => sum + node.tokens, 0);
  const minimumTailTokens = Math.floor((contextWindow - outputReserve) * .08);
  assert.ok(retainedTailTokens >= minimumTailTokens, '8% raw tail budget preserved');
  const checkpointSeq = session.surface.nodes.find(seq => seq !== before.nodes[0].seq && !before.nodes.some(node => node.seq === seq));
  const framedSummaryTokens = meter.estimateMessage(session.deriveEventMessage(session.eventAt(checkpointSeq)));
  assert.ok(framedSummaryTokens <= 4352, 'bounded framed checkpoint');
  assert.ok(metrics.summaryContainsSentinel, 'summary retained task sentinel');
  const report = { ok: true, isolation: 'detached real DSH Session; real TokenMeter; installed engine; real model HTTP; no bot/store/plugins', engineSha256: sha(engineSource), model, contextWindow, beforeTokens: before.totalTokens, afterTokens: after.totalTokens, retainedTailTokens, minimumTailTokens, framedSummaryTokens, maxOutputTokens: metrics.maxTokens, modelCalls: metrics.calls, providerUsage: metrics.providerUsage, originalEventsPreserved: originals.length, summaryContainsSentinel: metrics.summaryContainsSentinel };
  console.log(JSON.stringify(report, null, 2));
};
main().catch(error => {
  const safeCodes = new Set(['ENOENT', 'EACCES', 'ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'ERR_ASSERTION', 'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_VALUE', 'ABORT_ERR']);
  const safe = { ok: false, stage, code: safeCodes.has(error?.code) ? error.code : 'REDACTED', type: ['TypeError', 'AssertionError', 'SyntaxError', 'Error', 'TimeoutError'].includes(error?.name) ? error.name : 'Error', noLiveSessionOpened: true };
  // Only source-local stack positions, never the message, remote data or paths.
  const frames = String(error?.stack ?? '').match(/dsh_compaction_near_reset_smoke\.mjs:[0-9]+:[0-9]+/g);
  if (frames) safe.frames = frames.slice(0, 4);
  const http = /^Real model HTTP status ([0-9]{3});/.exec(error?.message ?? '');
  if (http) safe.httpStatus = Number(http[1]);
  console.error(JSON.stringify(safe));
  process.exitCode = 1;
});
