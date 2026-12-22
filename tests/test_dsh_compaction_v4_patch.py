"""Authored fixtures always run; exact installed build via DSH_COMPACTION_V3_SOURCE.
No vendor source is stored in this repository. Node runs isolated VM code only;
all providers, persistence, streams and tools are inert authored doubles.
"""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('compaction_v4', ROOT / 'scripts/dsh_compaction_v4_patch.py')
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)


def authored_source():
    # Exact anchors are tested independently from this small executable fixture.
    return ('\n'.join(old for old, _ in p.REPLACEMENTS) + '\n').encode()


HARNESS = r'''
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const source=fs.readFileSync(process.argv[1],'utf8'),full=process.argv[2]==='full';
const schema=new Proxy(function(){},{get:()=>schema,apply:()=>schema});
class Assembler {
 constructor(){this.items=[];this._finish={kind:'stop'}}
 push(chunk){if(chunk.type==='finish')this._finish=chunk.reason;if(chunk.type==='usage')this.usage=chunk.usage;if(chunk.type==='text')this.items.push({type:'text',text:chunk.text})}
 get finish(){return this._finish} blocks(){return this.items}
}
const ctx={console,Set,WeakMap,Map,Error,AbortSignal,JSON,...crypto,isDeepStrictEqual:require('node:util').isDeepStrictEqual,
 z:schema,CompactionEngine:class{},CompactionId:x=>x,SessionSeq:x=>x,
 CONTEXT_WINDOW_EXCEEDED_CODE:'CONTEXT_WINDOW_EXCEEDED',
 ManualCompactionError:class extends Error{constructor(c,m){super(m);this.code=c}},
 LlmError:class extends Error{static fromFailure(f){return Object.assign(new Error(f.message),{code:f.code})}},
 compactCheckpointSource:id=>({type:'compaction',id}),createUserMessage:x=>({role:'user',...x}),
 toolPairingBalancedBefore:(s,n)=>!s.unbalancedBefore?.has(n),toolPairingBalancedAfter:(s,n)=>!s.unbalancedAfter?.has(n),
 errorChain:e=>e.message,deepFreeze:x=>x,contentHasImage:()=>false,BlockAssembler:Assembler};
const body=full?source.replace(/^import .*;\r?\n/gm,'').replace(/^export .*;\r?$/gm,''):source;
vm.runInNewContext(body+'\nthis.api={oakCompactionBudget,oakSafePrefix,summarizeWithLlm'+(full?',BasicCompactionEngine':'')+'};',ctx);
const api=ctx.api;
function fixture(){
 const events=[{seq:0,type:'system/message',data:{content:'system'}},...[1,2,3].map(seq=>({seq,type:'user/message',data:{content:'original-'+seq}})),{seq:4,type:'turn/start',data:{turn:1}}];
 const header={config:{provider:'gemini',model:'gemini-helium-ais',maxTokens:8192},tools:[]};
 const session={seq:5,id:'authored',tokens:{0:100,1:28000,2:24000,3:5500},surface:{nodes:[0,1,2,3],replaceGeneration:0},
 requestHeader:()=>header,toolHistory:()=>[],eventAt:n=>events[n],
 deriveEventMessage:e=>({role:e.type==='system/message'?'system':'user',n:e.seq,content:[{type:'text',text:e.data.content}]}),
 append(type,data,options){const e={seq:this.seq++,type,data};events.push(e);if(options?.surfaceOp){const o=options.surfaceOp,a=this.surface.nodes.indexOf(o.startSeq),b=this.surface.nodes.indexOf(o.endSeq);this.surface.nodes.splice(a,b-a+1,e.seq);this.tokens[e.seq]=100;this.surface.replaceGeneration++}return e}
 };
 const meter={measure:s=>({totalTokens:s.surface.nodes.reduce((n,x)=>n+s.tokens[x],0)+100,nodes:s.surface.nodes.map(seq=>({seq,tokens:s.tokens[seq],heuristicTokens:s.tokens[seq]}))}),estimateMessage:m=>m.n===undefined?Math.ceil(JSON.stringify(m).length/4)+8:session.tokens[m.n]};
 const warnings=[],infos=[],requests=[];let window=65536,mode='stop',calls=0;
 const context={tokenMeter:meter,get:()=>undefined,logger:{warn:x=>warnings.push(x),info:x=>infos.push(x)},llm:{resolveModelInfo:async()=>({context:{contextWindow:window},defaultMaxTokens:32768}),stream:async function*(o){requests.push(o);calls++;yield{type:'text',text:'valid concise checkpoint'};yield{type:'usage',usage:{inputTokens:1000,outputTokens:1792}};if(mode==='throw')throw new Error('transport unrelated');if(mode==='missing')return;if(mode==='error'||mode==='first-error'&&calls===1)yield{type:'finish',reason:{kind:'error',failure:{message:'Stream ended without finish_reason'}}};else if(mode==='max'||mode==='first-max'&&calls===1)yield{type:'finish',reason:{kind:'max-tokens'}};else if(mode==='tool')yield{type:'finish',reason:{kind:'tool-use'}};else yield{type:'finish',reason:{kind:'stop'}};}}};
 const config={auto:true,thresholdRatio:.8,retainRatio:.08,headroomTokens:50,maxTokens:4096,compactionRetries:1,maxOverflowRetries:1,summarizationProvider:'',summarizationModel:'',modelPolicies:[]};
 const agent={session,options:header.config};
 const input={messages:session.surface.nodes.slice(0,3).map(n=>session.deriveEventMessage(events[n])),tools:[]};
 let engine;
 if(full){engine=Object.create(api.BasicCompactionEngine.prototype);engine.ctx=context;engine.config=config;engine.noProgressRegions=new WeakMap();engine.overflowAgents=new WeakMap();engine.overflowRetries=new WeakMap();engine.warnedPressureConfigTargets=new Set()}
 return{session,meter,context,config,agent,input,engine,events,header,warnings,requests,infos,setWindow:x=>window=x,setMode:x=>mode=x,get calls(){return calls}};
}
let passed=0;
async function test(name,f){await f();passed++;console.log('PASS '+name)}
(async()=>{
await test('whole-session over window does not charge unrelated tail',async()=>{const f=fixture();f.session.tokens[3]=140000;f.setWindow(128000);const b=api.oakCompactionBudget(f.context,f.input,f.agent,f.header.config,{context:{contextWindow:128000}});assert.ok(b.fullSessionTokens>128000);assert.ok(b.available>70000);await api.summarizeWithLlm(f.context,f.config,f.input,f.agent);assert.equal(f.calls,1);assert.equal(f.requests[0].maxTokens,4096)});
await test('calibrated actual input includes system tools instruction safety',async()=>{const f=fixture(),m=f.meter.measure;f.meter.measure=s=>{const r=m(s);r.nodes.forEach(n=>n.tokens*=2);r.totalTokens=r.nodes.reduce((s,n)=>s+n.tokens,0)+333;return r};const b=api.oakCompactionBudget(f.context,f.input,f.agent,f.header.config,{context:{contextWindow:128000}});assert.equal(b.inputTokens,(100+28000+24000)*2+333);assert.equal(b.scale,2);assert.equal(b.safetyTokens,2560);assert.equal(b.available,128000-b.inputTokens-b.instructionTokens-2560)});
await test('oversized actual input fails closed before request',async()=>{const f=fixture();f.session.tokens[1]=90000;f.session.tokens[2]=90000;const before=JSON.stringify(f.events);await assert.rejects(()=>api.summarizeWithLlm(f.context,f.config,f.input,f.agent),/cannot fit actual input/);assert.equal(f.calls,0);assert.equal(JSON.stringify(f.events),before)});
await test('fresh retry after missing finish reason never salvages first text',async()=>{const f=fixture();f.setMode('first-error');const out=await api.summarizeWithLlm(f.context,f.config,f.input,f.agent);assert.equal(f.calls,2);assert.equal(out.summary.length,1);assert.match(f.warnings[0],/outputTokens=1792/)});
await test('persistent missing finish reason rejects after exactly two calls',async()=>{const f=fixture();f.setMode('error');await assert.rejects(()=>api.summarizeWithLlm(f.context,f.config,f.input,f.agent),/original history preserved/);assert.equal(f.calls,2)});
await test('truncated checkpoint rejects, bounded fresh retry can succeed',async()=>{const f=fixture();f.setMode('first-max');await api.summarizeWithLlm(f.context,f.config,f.input,f.agent);assert.equal(f.calls,2);f.setMode('max');await assert.rejects(()=>api.summarizeWithLlm(f.context,f.config,f.input,f.agent),/truncated/);assert.equal(f.calls,4)});
await test('assembler default stop cannot authorize absent terminal',async()=>{const f=fixture();f.setMode('missing');await assert.rejects(()=>api.summarizeWithLlm(f.context,f.config,f.input,f.agent),/missing explicit terminal/);assert.equal(f.calls,1)});
await test('unrelated transport error is not retried',async()=>{const f=fixture();f.setMode('throw');await assert.rejects(()=>api.summarizeWithLlm(f.context,f.config,f.input,f.agent),/transport unrelated/);assert.equal(f.calls,1)});
await test('tool-use terminal cannot become checkpoint',async()=>{const f=fixture();f.setMode('tool');await assert.rejects(()=>api.summarizeWithLlm(f.context,f.config,f.input,f.agent),/requires stop/)});
await test('no unsupported reasoning off override or completion/data leak',async()=>{const f=fixture();await api.summarizeWithLlm(f.context,f.config,f.input,f.agent);assert.equal(f.requests[0].purpose,'compaction');assert.ok(!('reasoningEffort' in f.requests[0]));assert.ok(!f.warnings.join('').includes('original-'))});
if(full){
await test('real safe-prefix picks longest balanced prefix',async()=>{const f=fixture();f.setWindow(40000);const r=api.oakSafePrefix(f.context,f.config,f.agent,{start:1,end:2},f.header.config,{context:{contextWindow:40000},defaultMaxTokens:32768});assert.equal(r.end,1);f.session.unbalancedAfter=new Set([1,2]);assert.throws(()=>api.oakSafePrefix(f.context,f.config,f.agent,{start:1,end:2},f.header.config,{context:{contextWindow:40000}}),/balanced|pair/)});
await test('real near-reset retains eight-percent raw tail and original log',async()=>{const f=fixture(),before=JSON.stringify(f.events);await f.engine.compactPressure(f.agent,f.header,undefined,false);assert.equal(f.calls,1);assert.ok(f.session.surface.nodes.includes(3));assert.equal(f.session.tokens[3],5500);assert.equal(JSON.stringify(f.events.slice(0,5)),before);const summary=f.events.find(e=>e.type==='compaction/summary');assert.deepEqual(Array.from(summary.data.shadowedSeqs),[1,2]);assert.equal(f.engine.nearResetBudgets.get(f.session),undefined)});
await test('real oversized session chunks balanced prefixes and retains tail',async()=>{const f=fixture();f.setWindow(100000);f.session.tokens={0:100,1:70000,2:70000,3:10000};const original=JSON.stringify(f.events.slice(0,4));await f.engine.compactPressure(f.agent,f.header,undefined,false);assert.equal(f.calls,2);assert.ok(f.session.surface.nodes.includes(3));assert.equal(f.events.filter(e=>e.type==='compaction/summary').length,2);assert.equal(JSON.stringify(f.events.slice(0,4)),original);for(const o of f.requests){const b=api.oakCompactionBudget(f.context,{messages:o.messages.slice(0,-1),tools:o.tools},f.agent,f.header.config,{context:{contextWindow:100000}});assert.ok(b.inputTokens+b.instructionTokens+b.safetyTokens+o.maxTokens<=100000)}});
await test('indivisible enormous tool unit fails without deleting data',async()=>{const f=fixture();f.setWindow(100000);f.session.tokens[1]=150000;f.session.unbalancedAfter=new Set([1]);f.session.unbalancedBefore=new Set([2]);const before=JSON.stringify(f.session.surface);await assert.rejects(()=>f.engine.compactPressure(f.agent,f.header,undefined,false),/balanced|fits|safe/);assert.equal(f.calls,0);assert.equal(JSON.stringify(f.session.surface),before)});
await test('real truncated/error paths never commit half checkpoint',async()=>{for(const mode of ['error','max','missing']){const f=fixture();f.setMode(mode);const before=JSON.stringify(f.session.surface);await assert.rejects(()=>f.engine.compactPressure(f.agent,f.header,undefined,false));assert.equal(JSON.stringify(f.session.surface),before);assert.equal(f.events.filter(e=>e.type==='compaction/summary').length,0);assert.equal(f.events.filter(e=>e.type==='compaction/start').length,1);assert.equal(f.events.filter(e=>e.type==='compaction/end').length,1)}});
await test('no-progress cache retained and prevents repeated empty work',async()=>{const f=fixture();f.engine.summarize=async()=>({summary:[{type:'text',text:'x'.repeat(10000)}]});let n=0;const run=f.engine.summarize;f.engine.summarize=async(...a)=>{n++;return run(...a)};f.session.tokens[1]=100;await assert.rejects(()=>f.engine.compactRegion(1,1,f.agent),/not smaller/);await assert.rejects(()=>f.engine.compactRegion(1,1,f.agent),/unchanged region/);assert.equal(n,1);assert.equal(f.session.surface.replaceGeneration,0);f.session.unbalancedAfter=new Set([1]);await assert.rejects(()=>f.engine.compactRegion(1,1,f.agent),/balanced/);assert.equal(n,1)});
await test('tail rounding outward never splits tool pairing',async()=>{const f=fixture();f.session.tokens={0:100,1:40000,2:12000,3:5500};f.session.unbalancedBefore=new Set([3]);await f.engine.compactPressure(f.agent,f.header,undefined,false);const s=f.events.find(e=>e.type==='compaction/summary');assert.deepEqual(Array.from(s.data.shadowedSeqs),[1]);assert.ok(f.session.surface.nodes.includes(2));assert.ok(f.session.surface.nodes.includes(3))});
}
console.log(JSON.stringify({mode:full?'real-v3-transformed':'authored',passed}));
})().catch(e=>{console.error(e);process.exitCode=1});
'''


class PatchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.source = authored_source()
        self.path = self.directory / 'index.js'
        self.path.write_bytes(self.source)

    def test_exact_v3_hash(self):
        self.assertEqual(p.V3_SHA256, '6315e14cae5c10fb5e56e09fef21c1c55f777f9d78f178744470327245074271')
        with self.assertRaisesRegex(p.PatchError, 'SHA256'):
            p.patch_source(self.source)

    def test_check_readonly(self):
        with patch.object(p, 'V3_SHA256', p.sha256(self.source)):
            report = p.check_or_apply(self.path)
        self.assertFalse(report['applied'])
        self.assertEqual(self.path.read_bytes(), self.source)
        self.assertEqual(list(self.directory.glob('*.bak')), [])

    def test_apply_backup_atomic_and_reapply(self):
        with patch.object(p, 'V3_SHA256', p.sha256(self.source)):
            real_replace = os.replace
            with patch.object(p.os, 'replace', wraps=real_replace) as replace:
                report = p.check_or_apply(self.path, True)
                replace.assert_called_once()
            self.assertEqual(Path(report['backup']).read_bytes(), self.source)
            self.assertEqual(p.sha256(self.path.read_bytes()), report['afterSha256'])
            with self.assertRaisesRegex(p.PatchError, 'SHA256'):
                p.check_or_apply(self.path, True)

    def test_atomic_failure_preserves_source_backup_and_cleans_temp(self):
        with patch.object(p, 'V3_SHA256', p.sha256(self.source)), patch.object(p.os, 'replace', side_effect=OSError('replace denied')):
            with self.assertRaisesRegex(OSError, 'replace denied'):
                p.check_or_apply(self.path, True)
        self.assertEqual(self.path.read_bytes(), self.source)
        self.assertEqual(next(self.directory.glob('*.bak')).read_bytes(), self.source)
        self.assertEqual(list(self.directory.glob('.oak-v4.*')), [])

    def test_altered_and_duplicate_anchors_rejected(self):
        for old, _ in p.REPLACEMENTS:
            for broken in [self.source.replace(old.encode(), b'', 1), self.source + old.encode()]:
                with patch.object(p, 'V3_SHA256', p.sha256(broken)):
                    with self.assertRaisesRegex(p.PatchError, 'anchor'):
                        p.patch_source(broken)

    def test_bad_hash_never_creates_backup(self):
        with self.assertRaisesRegex(p.PatchError, 'SHA256'):
            p.check_or_apply(self.path, True)
        self.assertEqual(list(self.directory.glob('*.bak')), [])

    def run_node(self, text, full, count):
        if not shutil.which('node'):
            self.fail('Node required for runtime safety tests')
        module = self.directory / 'rewritten.js'
        module.write_text(text, encoding='utf-8')
        result = subprocess.run(['node', '-e', HARNESS, str(module), 'full' if full else 'authored'], text=True, capture_output=True, encoding='utf-8')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        report = json.loads(result.stdout.splitlines()[-1])
        self.assertEqual(report['passed'], count)
        print(result.stdout, end='')

    def test_source_changed_after_backup_refused(self):
        real_mkstemp = p.tempfile.mkstemp
        def changed(*args, **kwargs):
            self.path.write_bytes(self.source + b'// concurrent edit')
            return real_mkstemp(*args, **kwargs)
        with patch.object(p, 'V3_SHA256', p.sha256(self.source)), patch.object(p.tempfile, 'mkstemp', side_effect=changed):
            with self.assertRaisesRegex(p.PatchError, 'source changed'):
                p.check_or_apply(self.path, True)
        self.assertTrue(self.path.read_bytes().endswith(b'// concurrent edit'))
        self.assertEqual(next(self.directory.glob('*.bak')).read_bytes(), self.source)

    def test_authored_runtime(self):
        # Executable authored shell uses helpers/rewritten budget+stream only.
        shell = '''async function summarizeWithLlm(ctx, config, input, agent, signal) {
const target=agent.options;
''' + p.NEW_BUDGET + '''
const options={...target,messages:[...input.messages,{role:'user',content:[{type:'text',text:instruction}]}],tools:input.tools,maxTokens,purpose:'compaction'};
''' + p.NEW_STREAM + '''
return {summary:assembler.blocks()};
}
function finishError(f){if(f.kind==='error')return new Error(f.failure.message);if(f.kind==='max-tokens')return Object.assign(new Error('summarization truncated at the token cap (incomplete checkpoint)'),{code:'MAX_TOKENS'})}
'''
        self.run_node(p.HELPERS + shell, False, 10)

    @unittest.skipUnless(os.environ.get('DSH_COMPACTION_V3_SOURCE'), 'set DSH_COMPACTION_V3_SOURCE for exact-v3 integration')
    def test_real_v3_transform_and_runtime(self):
        source = Path(os.environ['DSH_COMPACTION_V3_SOURCE']).read_bytes()
        self.assertEqual(p.sha256(source), p.V3_SHA256)
        transformed = p.patch_source(source)
        self.assertEqual(p.sha256(transformed), '3100e028247c8e3e8cca493a779a3d449bda4a8ade64287fbddf29cdf48d824b')
        self.run_node(transformed.decode(), True, 17)
        self.path.write_bytes(source)
        checked = p.check_or_apply(self.path)
        applied = p.check_or_apply(self.path, True)
        self.assertEqual(checked['afterSha256'], applied['afterSha256'])
        self.assertEqual(Path(applied['backup']).read_bytes(), source)
        with self.assertRaisesRegex(p.PatchError, 'SHA256'):
            p.check_or_apply(self.path, True)


if __name__ == '__main__':
    unittest.main(verbosity=2)
