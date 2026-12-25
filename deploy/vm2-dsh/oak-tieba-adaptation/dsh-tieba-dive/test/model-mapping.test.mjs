import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { prepareModelMapping, modelMappingPublicError, validateModelProfile, resolveCompactionOverride } from '../lib/model-mapping.mjs'

const PI = '@deepseek-ai/dsh-llm-pi-ai'
const LOCAL = '@deepseek-ai/dsh-credentials-local'
const MODEL = '@deepseek-ai/dsh-agent-default-model'
async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'tieba-mapping-test-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const source = path.join(home, '.credentials.yaml')
  await fs.writeFile(source, 'fixture owned by fake credentials service; never parsed', {mode: 0o600})
  await fs.chmod(source, 0o600)
  const state = { key: 'SENTINEL-secret-old-1234567', source: 'file', routes: {
    'route-a': { api: 'openai-completions', baseURL: 'https://example.invalid/v1', apiKeyEnv: 'MODEL_KEY', headers: {'X-Routing': 'tenant-a'}, compat: {thinkingFormat: 'deepseek'}, retryPolicy: {mode: 'normal', maxRetries: 2}, models: [{id: 'one', contextWindow: 200000, maxTokens: 1500}, {id: 'two'}] },
    'route-b': {api: 'anthropic-messages', baseURL: 'https://other.invalid', apiKeyEnv: 'MODEL_KEY', models: [{id: 'other'}]},
  }, resolutions: 0, creds: 0, failResolve: false }
  const target = [
    {id: 'llm-pi-ai', name: PI, config: {providers: {retained: {apiKeyEnv:'OTHER_KEY'}}}},
    {id: 'credentials', name: LOCAL, disabled: true, config: {debounceMs: 250}},
    {id: 'agent-default-model', name: MODEL, config: {provider: {__jsExpr:'doNotEvaluate()'}, model: {__jsExpr:'doNotEvaluate()'}}},
    {id:'web-must-not-copy',name:'host-web'},
  ]
  const entries = [
    {options:{id:'web-pi',name:PI}, disabled:false, fiber:{effectiveConfig:{providers:{get:()=>state.routes}}}},
    {options:{id:'credentials',name:LOCAL},disabled:false,fiber:{effectiveConfig:{path:source}}},
  ]
  const services = {
    llm:{ listProviders:()=>Object.keys(state.routes).map(id=>({id})), listConfigurableProviders:()=>Object.keys(state.routes).map(provider=>({provider,settingsNs:'web-pi',settingsPath:['providers',provider]})), resolveModelInfo:async(provider,id)=>{state.resolutions++;if(state.failResolve)throw Error(state.key);return {provider,id,context:{}}}},
    credentials:{resolve:async()=>{state.creds++;return state.key ? {value:state.key,source:state.source}:undefined}},
    loader:{entries:()=>entries},profileContext:{dir:path.join(home,'profiles','web')},
  }
  const runtime = {anchor:path.join(home,'package.json'),boot:{loadProfile:()=>({layers:[{packageName:'@deepseek-ai/dsh-headless',patches:[]}],patches:[]}),composeEntries:()=>structuredClone(target)}}
  const opts = {ctx:{get:k=>services[k]},profile:'headless',provider:'route-a',model:'one',runtime, runtimeDir:path.join(home,'runtime')}
  return {state,target,entries,services,opts,home,source}
}
async function overlay(f, options) { const m=await prepareModelMapping({...f.opts,...options});const rows=JSON.parse(await fs.readFile(m.patchFile,'utf8'));return {m,rows,route:rows[0].config.providers[m.selection.provider]} }

test('projects selected route/model with protocol, compat, headers and safe credentials config',async t=>{
 const f=await fixture(t);const before=structuredClone(f.target);const {m,rows,route}=await overlay(f)
 assert.deepEqual(Object.keys(rows[0].config.providers),['route-a']);assert.deepEqual(route.models,[f.state.routes['route-a'].models[0]])
 assert.equal(route.api,'openai-completions');assert.equal(route.compat.thinkingFormat,'deepseek');assert.deepEqual(route.headers,{'X-Routing':'tenant-a'})
 assert.deepEqual(rows[1],{id:'credentials',name:LOCAL,disabled:false,config:{path:f.source,watch:false,debounceMs:250}})
 assert.deepEqual(rows[2].config,{provider:'route-a',model:'one'});assert.deepEqual(f.target,before)
 assert.equal(rows.length,3);assert.ok(!JSON.stringify(rows).includes(f.state.key));assert.ok(!JSON.stringify(rows).includes('host-web'))
 await m.cleanup();await m.cleanup();await assert.rejects(fs.access(m.patchFile))
})
test('switches provider, model and hot endpoint on next round',async t=>{
 const f=await fixture(t);const first=await overlay(f);const b=await overlay(f,{provider:'route-b',model:'other'})
 f.state.routes['route-a'].baseURL='https://changed.invalid/v2';const a=await overlay(f,{model:'two'})
 assert.equal(b.route.api,'anthropic-messages');assert.deepEqual(b.route.models,[{id:'other'}]);assert.equal(a.route.baseURL,'https://changed.invalid/v2');assert.equal(a.route.models[0].id,'two')
 assert.equal(first.route.baseURL,'https://example.invalid/v1');assert.equal(f.state.resolutions,3);assert.equal(f.state.creds,3)
 await Promise.all([first.m.cleanup(),b.m.cleanup(),a.m.cleanup()])
})
test('projects supported reasoning effort and rejects unsupported values', async t => {
 const f = await fixture(t)
 f.services.llm.resolveModelInfo = async (provider, id) => ({ provider, id, reasoning: { efforts: ['low','medium','high'].map(id => ({id})) } })
 for (const reasoningEffort of ['low','medium','high']) {
  const {m, rows} = await overlay(f, {reasoningEffort})
  assert.equal(rows[2].config.reasoningEffort, reasoningEffort)
  assert.equal(m.selection.reasoningEffort, reasoningEffort)
  await m.cleanup()
 }
 f.services.llm.resolveModelInfo = async (provider,id) => ({provider,id,reasoning:{efforts:[{id:'medium'}],defaultEffort:'medium'}})
 const defaultMapping = await overlay(f)
 assert.equal(defaultMapping.rows[2].config.reasoningEffort, 'medium')
 await defaultMapping.m.cleanup()
 await assert.rejects(prepareModelMapping({...f.opts, reasoningEffort: 'invalid'}), {code:'MODEL_MAPPING_EFFORT'})
 f.services.llm.resolveModelInfo = async (provider,id) => ({provider,id})
 await assert.rejects(prepareModelMapping({...f.opts, reasoningEffort: 'low'}), {code:'MODEL_MAPPING_EFFORT'})
 const {m,rows} = await overlay(f)
 assert.equal(Object.hasOwn(rows[2].config, 'reasoningEffort'), false)
 await m.cleanup()
})
test('hot key resolves each time without writing either key',async t=>{
 const f=await fixture(t);const old=f.state.key;const first=await overlay(f);f.state.key='SENTINEL-secret-new-7654321';const second=await overlay(f)
 for(const {m} of [first,second]){const text=await fs.readFile(m.patchFile,'utf8');assert.ok(!text.includes(old));assert.ok(!text.includes(f.state.key));await m.cleanup()}
 assert.equal(f.state.creds,2)
})
test('missing provider, model, credentials and unsupported adapter fail clearly and redact upstream errors',async t=>{
 const f=await fixture(t)
 await assert.rejects(prepareModelMapping({...f.opts,provider:'absent'}),{code:'MODEL_MAPPING_PROVIDER'})
 await assert.rejects(prepareModelMapping({...f.opts,model:'absent'}),{code:'MODEL_MAPPING_MODEL'})
 f.state.failResolve=true;await assert.rejects(prepareModelMapping(f.opts),e=>e.code==='MODEL_MAPPING_MODEL'&&!e.message.includes(f.state.key));f.state.failResolve=false
 f.state.key='';await assert.rejects(prepareModelMapping(f.opts),{code:'MODEL_MAPPING_CREDENTIAL'})
 f.state.key='recovered-key';f.entries[0].options.name='unknown-adapter';await assert.rejects(prepareModelMapping(f.opts),{code:'MODEL_MAPPING_ADAPTER'})
 assert.ok(!modelMappingPublicError(Error('SECRET https://private')).includes('SECRET'))
})
test('special model ids remain exact inert JSON including quotes, slash and YAML-like syntax',async t=>{
 const f=await fixture(t);const id='model/雪: !!js "process.env.KEY" # x';f.state.routes['route-a'].models=[{id}]
 const {m,route,rows}=await overlay(f,{model:id});assert.equal(route.models[0].id,id);assert.equal(rows[2].config.model,id);await m.cleanup()
})
test('rejects plaintext secrets in headers and URL, never reflects values',async t=>{
 const f=await fixture(t)
 for(const change of [()=>f.state.routes['route-a'].headers={Authorization:'Bearer '+f.state.key},()=>{f.state.routes['route-a'].headers={'X-Custom':f.state.key}},()=>{f.state.routes['route-a'].headers={};f.state.routes['route-a'].baseURL='https://user:password@example.invalid'},()=>{f.state.routes['route-a'].baseURL='https://example.invalid?api_key=private'}]){
  change();await assert.rejects(prepareModelMapping(f.opts),e=>e.code==='MODEL_MAPPING_SECRET_CONFIG'&&!e.message.includes(f.state.key)&&!e.message.includes('private'))
 }
})
test('concurrent rounds own distinct files and cleanup does not delete peers',async t=>{
 const f=await fixture(t);const results=await Promise.all(Array.from({length:12},()=>prepareModelMapping(f.opts)))
 assert.equal(new Set(results.map(m=>m.patchFile)).size,12);await results[0].cleanup();await fs.access(results[1].patchFile)
 await Promise.all(results.map(m=>m.cleanup()))
})
test('private directories 0700 and files 0600 retain current uid on POSIX',async t=>{
 if(process.platform==='win32'){t.skip('POSIX ownership and modes require Linux');return}
 const f=await fixture(t);const {m}=await overlay(f);const st=await fs.stat(m.patchFile);assert.equal(st.mode&0o777,0o600);assert.equal(st.uid,process.getuid());assert.equal((await fs.stat(path.dirname(m.patchFile))).mode&0o777,0o700);assert.equal((await fs.stat(f.opts.runtimeDir)).mode&0o777,0o700);await m.cleanup()
 await fs.chmod(f.source,0o644);await assert.rejects(prepareModelMapping(f.opts),{code:'MODEL_MAPPING_PERMISSIONS'})
})
test('validates target profile before config reads, rejects missing/disabled headless support',async t=>{
 const f=await fixture(t)
 for(const profile of ['../web','headless --patch bad','/tmp/a','', 'web.foo'])assert.throws(()=>validateModelProfile(profile),{code:'MODEL_MAPPING_PROFILE'})
 f.runtime=f.opts.runtime;f.runtime.boot.loadProfile=()=>({layers:[],patches:[]});await assert.rejects(prepareModelMapping(f.opts),{code:'MODEL_MAPPING_PROFILE'})
 f.runtime.boot.loadProfile=()=>({layers:[{packageName:'@deepseek-ai/dsh-headless',patches:[]}],patches:[]});f.target[0].disabled=true;await assert.rejects(prepareModelMapping(f.opts),{code:'MODEL_MAPPING_HEADLESS_PROVIDER'})
})
test('supports exact inherited process env credentials and rejects unavailable environment source',async t=>{
 const f=await fixture(t);f.state.source='env';const previous=process.env.MODEL_KEY
 try {process.env.MODEL_KEY=f.state.key;const {m}=await overlay(f);await m.cleanup();process.env.MODEL_KEY='different';await assert.rejects(prepareModelMapping(f.opts),{code:'MODEL_MAPPING_CREDENTIAL_SOURCE'})}finally{if(previous===undefined)delete process.env.MODEL_KEY;else process.env.MODEL_KEY=previous}
})
test('preserves compaction-basic summarizationProvider route when projecting primary provider', async t => {
  const f = await fixture(t)
  f.target.push({
    id: 'compaction-basic',
    name: '@deepseek-ai/dsh-compaction-basic',
    config: { thresholdRatio: 0.25, summarizationProvider: 'route-b', summarizationModel: 'other' },
  })
  const { m, rows } = await overlay(f, { provider: 'route-a', model: 'one' })
  assert.deepEqual(Object.keys(rows[0].config.providers).sort(), ['route-a', 'route-b'])
  assert.deepEqual(rows[0].config.providers['route-b'].models, [{ id: 'other' }])
  assert.ok(!JSON.stringify(rows).includes(f.state.key))
  await m.cleanup()
})
test('keeps a safe threshold when auxiliary window is smaller', () => {
  assert.deepEqual(resolveCompactionOverride({ thresholdRatio: 0.25, retainRatio: 0.08 }, 256000, 128000), { thresholdRatio: 0.25, retainRatio: 0.08 })
  const capped = resolveCompactionOverride({ thresholdRatio: 0.25, retainRatio: 0.08 }, 1048576, 128000)
  assert.equal(capped.thresholdRatio, 0.07)
  assert.ok(capped.retainRatio >= 0.02 && capped.retainRatio < capped.thresholdRatio)
  assert.deepEqual(resolveCompactionOverride({ thresholdRatio: 0.25, retainRatio: 0.08 }, 256000, NaN), undefined)
})

test('rejects unknown schema fields and dynamic credential config safely',async t=>{
 const f=await fixture(t);f.state.routes['route-a'].futureSecret='value';await assert.rejects(prepareModelMapping(f.opts),{code:'MODEL_MAPPING_SCHEMA'});delete f.state.routes['route-a'].futureSecret
 f.state.routes['route-a'].headers={'X-Whatever':{__jsExpr:'process.env.SECRET'}};await assert.rejects(prepareModelMapping(f.opts),{code:'MODEL_MAPPING_CONFIG'})
})
