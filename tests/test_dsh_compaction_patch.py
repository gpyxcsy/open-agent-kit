"""Isolated patch and engine tests: no SSH, live package, or model calls.

Optional full inspected-build integration:
DSH_COMPACTION_SOURCE=/path/to/read-only/upstream/index.js python -m unittest discover -s tests -p test_dsh_compaction_patch.py -v
The source is not vendored. All rewritten modules/packages live in TemporaryDirectory.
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
spec = importlib.util.spec_from_file_location("dsh_compaction_patch", str(ROOT / "scripts" / "dsh_compaction_basic_patch.py"))
patcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(patcher)

# Deliberately minimal authored fixture: exact patch anchors, not vendored code.
def authored_source():
    anchors = []
    for index, (old, _) in enumerate(patcher.REPLACEMENTS):
        if not any(old in replacement for _, replacement in patcher.REPLACEMENTS[:index]):
            anchors.append(old)
    return ("\n".join(anchors) + "\n").encode("utf-8")


NODE_HARNESS = r'''
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const full = process.argv[2] === 'full';
const source = fs.readFileSync(process.argv[1], 'utf8');
const schema = new Proxy(function () {}, { get: () => schema, apply: () => schema });
const context = {
  console, Set, WeakMap, Error, AbortSignal, JSON, ...crypto, isDeepStrictEqual,
  z: schema, CompactionEngine: class {}, CompactionId: x => x, SessionSeq: x => x,
  CONTEXT_WINDOW_EXCEEDED_CODE: 'CONTEXT_WINDOW_EXCEEDED',
  ManualCompactionError: class extends Error { constructor(code,message,options){super(message,options);this.code=code} }, LlmError: class extends Error {},
  compactCheckpointSource: id => ({ type: 'compaction', id }),
  createUserMessage: x => ({ role: 'user', ...x }),
  toolPairingBalancedBefore: (s, n) => !s.unbalancedBefore?.has(n),
  toolPairingBalancedAfter: (s, n) => !s.unbalancedAfter?.has(n),
  errorChain: e => [{ message: e.message }], deepFreeze: x => x,
  contentHasImage: () => false, assertNever: () => { throw Error('assertNever'); }
};
let script;
if (full) {
  script = source.replace(/^import .*;\r?\n/gm, '').replace(/^export .*;\r?$/gm, '');
} else {
  script = `var SurfaceChangedError = class extends Error {};
var CompactionNoProgressError = class extends Error { code = 'COMPACTION_NO_PROGRESS'; cached = false; };
function assertNoActiveCompaction(s) { if (s.locked) throw Error('busy'); }
function validateSurfaceRegion(s, start, end) {
 const startIdx=s.surface.nodes.indexOf(start), endIdx=s.surface.nodes.indexOf(end);
 if(startIdx<0||endIdx<startIdx) throw Error('range');
 if(!toolPairingBalancedBefore(s,start)||!toolPairingBalancedAfter(s,end)) throw Error('pair');
 return {start,end,startIdx,endIdx,shadowedSeqs:s.surface.nodes.slice(startIdx,endIdx+1)};
}
function prepareCompaction(d,s,r) { return {...r, selectedNodes:d.meter.measure(s).nodes.slice(r.startIdx,r.endIdx+1), input:{ messages:r.shadowedSeqs.map(n=>s.deriveEventMessage(s.eventAt(n))), tools:s.requestHeader().tools }}; }
async function compactSurfaceRegion(d,s,start,end,agent,options,signal) {
 const range=validateSurfaceRegion(s,start,end); s.append('compaction/start',{});
 try {
 const result=await d.summarize({},agent,signal);
 if(d.meter.estimateMessage(result)>=range.shadowedSeqs.reduce((n,seq)=>n+s.tokens[seq],0)) throw new CompactionNoProgressError('summary is not smaller');
 s.append('compaction/summary',result); s.append('user/message',result,{surfaceOp:{startSeq:start,endSeq:end}}); return result;
 } finally { s.append('compaction/end',{}); }
}
var BasicCompactionEngine = class {` + source + `};`;
}
vm.runInNewContext(script + '\nthis.Engine=BasicCompactionEngine;' + (full ? '\nthis.runSummarizer=summarizeWithLlm;' : ''), context);
const Engine=context.Engine;
function fixture() {
 const listeners={}; let calls=0, text='x'.repeat(1600), fail, during;
 const events=[{seq:0,type:'system/message',data:{content:'system'}}, ...[1,2,3].map(seq=>({seq,type:'user/message',data:{content:'original-'+seq}})),{seq:4,type:'turn/start',data:{turn:'turn-1'}}];
 const header={config:{provider:'test',model:'model',maxTokens:100},tools:[]};
 const session={seq:5,id:'isolated',tokens:{0:10,1:100,2:100,3:100}, surface:{nodes:[0,1,2,3],replaceGeneration:0},
   requestHeader:()=>header, toolHistory:()=>[], eventAt:n=>events[n],
   deriveEventMessage:e=>({role:e.type==='system/message'?'system':'user',content:[{type:'text',text:e.data.content}]}),
   append(type,data,options){ const event={seq:this.seq++,type,data}; events.push(event);
     if(options?.surfaceOp){const op=options.surfaceOp,a=this.surface.nodes.indexOf(op.startSeq),b=this.surface.nodes.indexOf(op.endSeq);this.surface.nodes.splice(a,b-a+1,event.seq);this.tokens[event.seq]=10;this.surface.replaceGeneration++;}
     return event;
   }
 };
 const meter={measure:s=>({totalTokens:s.surface.nodes.reduce((n,x)=>n+s.tokens[x],0), nodes:s.surface.nodes.map(seq=>({seq,tokens:s.tokens[seq],heuristicTokens:s.tokens[seq]}))}),estimateMessage:()=>Math.ceil(text.length/4)+20};
 const engine=Object.create(Engine.prototype);
 engine.config={thresholdRatio:.8,retainTokens:100,headroomTokens:50,maxTokens:200,compactionRetries:1,maxOverflowRetries:1,summarizationProvider:'',summarizationModel:'',auto:true,modelPolicies:[]};
 engine.noProgressRegions=new WeakMap(); engine.overflowAgents=new WeakMap();engine.overflowRetries=new WeakMap();engine.warnedPressureConfigTargets=new Set();
 const warnings=[];
 engine.ctx={tokenMeter:meter,get:()=>undefined,llm:{resolveModelInfo:async()=>({context:{contextWindow:400}})},logger:{warn:x=>warnings.push(x),info:()=>{}},on:(name,fn)=>{listeners[name]=fn},waterfall:()=>false};
 engine.summarize=async()=>{calls++;if(during) during(); if(fail)throw fail;return {summary:[{type:'text',text}],provider:'test',model:'model',maxTokens:200};};
 if(!full)engine.regionDependencies=()=>({meter,summarize:(...args)=>engine.summarize(...args)});
 const agent={session,options:{provider:'test',model:'model'}};
 return {engine,session,agent,events,header,warnings,listeners,get calls(){return calls},setText:x=>text=x,setFail:x=>fail=x,setDuring:x=>during=x};
}
async function rejected(fn, pattern) { await assert.rejects(fn,pattern); }
(async()=>{
 let count=0;
 async function test(name,fn){await fn();console.log('PASS '+name);count++;}
 await test('same non-shrink failure is not summarized twice; original surface/text retained',async()=>{
 const f=fixture(), before=JSON.stringify(f.session.surface), originals=JSON.stringify(f.events.slice(0,4));
 await rejected(()=>f.engine.compactRegion(1,2,f.agent),/not smaller/);
 const eventCount=f.events.length;
 await rejected(()=>f.engine.compactRegion(1,2,f.agent),/unchanged region/);
 assert.equal(f.calls,1);assert.equal(f.events.length,eventCount);assert.equal(JSON.stringify(f.session.surface),before);assert.equal(JSON.stringify(f.events.slice(0,4)),originals);
 assert.equal(f.events.filter(e=>e.type==='compaction/start').length,1);assert.equal(f.events.filter(e=>e.type==='compaction/end').length,1);assert.equal(f.events.filter(e=>e.type==='compaction/summary').length,0);
 });
 await test('same-size changed selected content can retry',async()=>{const f=fixture();await rejected(()=>f.engine.compactRegion(1,2,f.agent),/not smaller/);f.events[1].data.content='rewritten-1';await rejected(()=>f.engine.compactRegion(1,2,f.agent),/not smaller/);assert.equal(f.calls,2);});
 await test('unrelated appended tail does not invalidate failure cache',async()=>{const f=fixture();await rejected(()=>f.engine.compactRegion(1,2,f.agent),/not smaller/);const e=f.session.append('user/message',{content:'tail'});f.session.surface.nodes.push(e.seq);f.session.tokens[e.seq]=1;await rejected(()=>f.engine.compactRegion(1,2,f.agent),/unchanged region/);assert.equal(f.calls,1);});
 await test('changed route can retry',async()=>{const f=fixture();await rejected(()=>f.engine.compactRegion(1,2,f.agent),/not smaller/);f.header.config.model='other';await rejected(()=>f.engine.compactRegion(1,2,f.agent),/not smaller/);assert.equal(f.calls,2);});
 await test('changed tool schema can retry',async()=>{const f=fixture();await rejected(()=>f.engine.compactRegion(1,2,f.agent),/not smaller/);f.header.tools.push({name:'new-tool'});await rejected(()=>f.engine.compactRegion(1,2,f.agent),/not smaller/);assert.equal(f.calls,2);});
 await test('valid shrink commits one replacement, retaining durable original events',async()=>{const f=fixture();f.setText('small');await f.engine.compactRegion(1,2,f.agent);assert.equal(f.calls,1);assert.equal(f.session.surface.replaceGeneration,1);assert.equal(f.session.surface.nodes.length,3);assert.equal(f.events[1].data.content,'original-1');assert.equal(f.events[2].data.content,'original-2');assert.equal(f.events.filter(e=>e.type==='compaction/summary').length,1);});
 await test('context errors are neither swallowed nor cached',async()=>{const f=fixture(),error=new Error('CONTEXT_WINDOW_EXCEEDED');f.setFail(error);for(let i=0;i<2;i++)await rejected(()=>f.engine.compactRegion(1,2,f.agent),/CONTEXT_WINDOW_EXCEEDED/);assert.equal(f.calls,2);assert.equal(f.session.surface.replaceGeneration,0);});
 await test('tool-pair boundary remains enforced on cache hit',async()=>{const f=fixture();await rejected(()=>f.engine.compactRegion(1,2,f.agent),/not smaller/);f.session.unbalancedAfter=new Set([2]);await rejected(()=>f.engine.compactRegion(1,2,f.agent),/pair|balanced/);assert.equal(f.calls,1);});
 await test('cancellation remains authoritative',async()=>{const f=fixture();await rejected(()=>f.engine.compactRegion(1,2,f.agent),/not smaller/);const controller=new AbortController();controller.abort(new Error('cancelled'));await rejected(()=>f.engine.compactRegion(1,2,f.agent,controller.signal),/cancelled/);assert.equal(f.calls,1);});
 await test('changed summarizer policy can retry',async()=>{const f=fixture();await rejected(()=>f.engine.compactRegion(1,2,f.agent),/not smaller/);f.engine.config.maxTokens=90;await rejected(()=>f.engine.compactRegion(1,2,f.agent),/not smaller/);assert.equal(f.calls,2);});
 await test('input changed during failed summarization is not poisoned by old failure',async()=>{const f=fixture();f.setDuring(()=>{f.events[1].data.content+=' changed'});for(let i=0;i<2;i++)await rejected(()=>f.engine.compactRegion(1,2,f.agent),/not smaller/);assert.equal(f.calls,2);assert.equal(f.engine.noProgressRegions.get(f.session),undefined);});
 await test('successful changed-input shrink clears stale failures',async()=>{const f=fixture();await rejected(()=>f.engine.compactRegion(1,2,f.agent),/not smaller/);f.events[1].data.content='new revision';f.setText('small');await f.engine.compactRegion(1,2,f.agent);assert.equal(f.engine.noProgressRegions.get(f.session),undefined);assert.equal(f.session.surface.replaceGeneration,1);});
 await test('bounded cache is per-session',async()=>{const f=fixture();for(let i=0;i<40;i++){f.events[1].data.content='revision-'+i;await rejected(()=>f.engine.compactRegion(1,2,f.agent),/not smaller/);}assert.equal(f.engine.noProgressRegions.get(f.session).size,32);const other=fixture();await rejected(()=>other.engine.compactRegion(1,2,other.agent),/not smaller/);assert.equal(other.calls,1);});
 if(full){
 const pressureFixture=()=>{const f=fixture();f.session.tokens={0:100,1:4000,2:4000,3:100};f.engine.config.headroomTokens=50;f.engine.ctx.llm.resolveModelInfo=async()=>({context:{contextWindow:10000}});f.setText('x'.repeat(40000));return f};
 await test('real compactPressure across steps sends one failing summary, not repeats',async()=>{const f=pressureFixture();for(let i=0;i<3;i++)await rejected(()=>f.engine.compactPressure(f.agent,f.header,undefined,false),/not smaller|unchanged region|checkpoint budget/);assert.equal(f.calls,1);assert.equal(f.session.surface.replaceGeneration,0);});
 await test('real pre-step warns once and preserves normal next dispatch',async()=>{const f=pressureFixture();f.engine._registerAutomaticCompaction();let next=0;for(let i=0;i<3;i++)await f.listeners['agent/pre-step']({agent:f.agent,signal:new AbortController().signal},()=>{next++});assert.equal(f.calls,1);assert.equal(f.warnings.length,1);assert.equal(next,3);});
 await test('real overflow cache hit preserves original request error, authorizes no retry',async()=>{const f=fixture();f.engine._registerAutomaticCompaction();let next=0;for(let i=0;i<3;i++)await f.listeners['agent/request-error']({agent:f.agent,failure:{code:'CONTEXT_WINDOW_EXCEEDED'},signal:new AbortController().signal},()=>{next++;return 'original-error'});assert.equal(f.calls,1);assert.equal(next,3);assert.equal(f.session.surface.replaceGeneration,0);});
 await test('real switch rejects rather than pretending below threshold',async()=>{const f=pressureFixture();for(let i=0;i<2;i++)await rejected(()=>f.engine.compactPressure(f.agent,f.header,undefined,true),/not smaller|unchanged region|checkpoint budget/);assert.equal(f.calls,1);});
 await test('tiny region is explicitly not useful and never loops or calls summary',async()=>{const f=fixture();f.engine.config.compactionRetries=999;await rejected(()=>f.engine.compactPressure(f.agent,f.header,undefined,false),/no useful safe range/);assert.equal(f.calls,0);assert.equal(f.session.surface.replaceGeneration,0);});
 await test('near-reset replaces entire safe prefix once and retains recent eight-percent tail',async()=>{const f=fixture();f.engine.config.retainTokens=40000;f.engine.config.maxTokens=8192;f.engine.ctx.llm.resolveModelInfo=async()=>({context:{contextWindow:65536},defaultMaxTokens:8192});f.session.tokens={0:100,1:28000,2:24000,3:5500};f.setText('small');const original=f.events[1];await f.engine.compactPressure(f.agent,f.header,undefined,false);assert.equal(f.calls,1);const summary=f.events.find(e=>e.type==='compaction/summary');assert.deepEqual(Array.from(summary.data.shadowedSeqs),[1,2]);assert.equal(f.session.surface.nodes.at(-1),3);assert.equal(f.events[1],original);assert.ok(f.warnings.length===0);});
 await test('near-reset never recursively summarizes just to cross threshold',async()=>{const f=pressureFixture();f.engine.config.compactionRetries=999;f.setText('small');await f.engine.compactPressure(f.agent,f.header,undefined,false);assert.equal(f.calls,1);});
 await test('near-reset checkpoint over destination budget fails before replacement',async()=>{const f=pressureFixture();f.setText('x'.repeat(12000));await rejected(()=>f.engine.compactPressure(f.agent,f.header,undefined,false),/checkpoint budget/);assert.equal(f.calls,1);assert.equal(f.session.surface.replaceGeneration,0);assert.equal(f.events.filter(e=>e.type==='compaction/summary').length,0);});
 await test('near-reset refuses fixed envelope or indivisible tail without an auxiliary request',async()=>{const f=pressureFixture(),measure=f.engine.ctx.tokenMeter.measure;f.engine.ctx.tokenMeter.measure=s=>{const m=measure(s);return {...m,totalTokens:m.totalTokens+7000}};await rejected(()=>f.engine.compactPressure(f.agent,f.header,undefined,false),/no safe destination budget/);assert.equal(f.calls,0);assert.equal(f.session.surface.replaceGeneration,0);});
 await test('real concise summarizer uses route-dependent cap and preserves instruction contract',async()=>{
 context.BlockAssembler=class{constructor(){this.finish={kind:'stop'}}push(){}blocks(){return [{type:'text',text:'checkpoint'}]}};
 for(const [window,expected] of [[32768,2048],[131072,4096]]){const f=fixture(),options=[];f.engine.config.maxTokens=65536;f.engine.ctx.llm.resolveModelInfo=async()=>({context:{contextWindow:window},defaultMaxTokens:8192});f.engine.ctx.llm.stream=async function*(o){options.push(o);yield {}};const out=await context.runSummarizer(f.engine.ctx,f.engine.config,{messages:[]},f.agent);assert.equal(options[0].maxTokens,expected);assert.equal(out.maxTokens,expected);assert.match(options[0].messages.at(-1).content[0].text,/at most 800 words/);assert.doesNotMatch(options[0].messages.at(-1).content[0].text,/EXACTLY the Markdown|Key Technical Concepts|Critical Context/);assert.ok(options[0].maxTokens+310+f.engine.ctx.tokenMeter.estimateMessage(options[0].messages.at(-1))+256<=window);}
 });
 await test('real concise summarizer reduces cap to remaining room and refuses no-room envelopes',async()=>{const f=fixture();f.engine.config.maxTokens=4096;f.engine.ctx.llm.resolveModelInfo=async()=>({context:{contextWindow:4096}});let calls=0,maxTokens;f.engine.ctx.llm.stream=async function*(o){calls++;maxTokens=o.maxTokens;yield {}};f.engine.ctx.tokenMeter.measure=()=>({totalTokens:3000});f.engine.ctx.tokenMeter.estimateMessage=()=>200;await context.runSummarizer(f.engine.ctx,f.engine.config,{messages:[]},f.agent);assert.equal(maxTokens,640);f.engine.ctx.tokenMeter.measure=()=>({totalTokens:3700});await rejected(()=>context.runSummarizer(f.engine.ctx,f.engine.config,{messages:[]},f.agent),/insufficient safe output budget/);assert.equal(calls,1);});
 await test('transaction budget reaches the real summarizer and bounds completion before generation',async()=>{const f=fixture();f.engine.config.maxTokens=65536;f.engine.ctx.llm.resolveModelInfo=async()=>({context:{contextWindow:131072},defaultMaxTokens:8192});f.engine.nearResetBudgets=new WeakMap([[f.session,{maxFramedTokens:1000}]]);let outputCap;f.engine.ctx.llm.stream=async function*(o){outputCap=o.maxTokens;yield {}};await Engine.prototype.summarize.call(f.engine,{messages:[]},f.agent);assert.equal(outputCap,744);});
 await test('eight-percent tail rounds outward rather than splitting a tool pair',async()=>{const f=fixture();f.engine.config.maxTokens=8192;f.engine.ctx.llm.resolveModelInfo=async()=>({context:{contextWindow:65536},defaultMaxTokens:8192});f.session.tokens={0:100,1:40000,2:12000,3:5500};f.session.unbalancedBefore=new Set([3]);f.setText('small');await f.engine.compactPressure(f.agent,f.header,undefined,false);const summary=f.events.find(e=>e.type==='compaction/summary');assert.deepEqual(Array.from(summary.data.shadowedSeqs),[1]);assert.equal(f.session.surface.nodes.at(-2),2);assert.equal(f.session.surface.nodes.at(-1),3);assert.equal(f.calls,1);});
 await test('real durable lock remains enforced on cache hit',async()=>{const f=fixture();await rejected(()=>f.engine.compactRegion(1,2,f.agent),/not smaller/);f.session.append('compaction/start',{turn:'turn-1'});await rejected(()=>f.engine.compactRegion(1,2,f.agent),/already in progress/);assert.equal(f.calls,1);});
 await test('real close failure is never cached or mistaken for no progress',async()=>{const f=fixture(),append=f.session.append;f.session.append=function(type,...args){if(type==='compaction/end')throw Error('durable close failed');return append.call(this,type,...args)};await rejected(()=>f.engine.compactRegion(1,2,f.agent),/durable close failed/);assert.equal(f.engine.noProgressRegions.get(f.session),undefined);assert.equal(f.session.surface.replaceGeneration,0);});
 }
 console.log(JSON.stringify({mode:full?'real-upstream':'authored-isolation',passed:count}));
})().catch(error=>{console.error(error);process.exitCode=1});
'''


class PatchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.package = self.directory / "package"
        (self.package / "lib").mkdir(parents=True)
        (self.package / "package.json").write_text(json.dumps({"name": patcher.PACKAGE_NAME, "version": patcher.VERSION}), encoding="utf-8")
        self.source = authored_source()
        (self.package / "lib" / "index.js").write_bytes(self.source)
        self.digest = patcher.sha256(self.source)

    def test_exact_upstream_hash_is_pinned(self):
        self.assertEqual(patcher.UPSTREAM_SHA256, "e1a3019949d01b22baa91d6eb672d9559d76b97fb5bb45e0428715a316bf11d4")

    def test_wrong_version_refused_without_mutation(self):
        with self.assertRaisesRegex(patcher.PatchError, "version"):
            patcher.patch_source(self.source, "0.2.2-rc.6")
        self.assertEqual((self.package / "lib" / "index.js").read_bytes(), self.source)

    def test_wrong_source_refused_without_backup(self):
        with self.assertRaisesRegex(patcher.PatchError, "SHA256"):
            patcher.check_or_apply(self.package, apply=True)
        self.assertEqual(list((self.package / "lib").glob("*.bak")), [])

    def test_each_missing_or_duplicate_anchor_refused(self):
        for anchor, _ in patcher.REPLACEMENTS:
            if anchor.encode() not in self.source:
                continue
            for broken in (self.source.replace(anchor.encode(), b"", 1), self.source + anchor.encode()):
                with patch.object(patcher, "UPSTREAM_SHA256", patcher.sha256(broken)):
                    with self.assertRaisesRegex(patcher.PatchError, "anchor"):
                        patcher.patch_source(broken)

    def test_default_is_readonly_check(self):
        with patch.object(patcher, "UPSTREAM_SHA256", self.digest):
            report = patcher.check_or_apply(self.package)
        self.assertFalse(report["applied"])
        self.assertEqual((self.package / "lib" / "index.js").read_bytes(), self.source)
        self.assertEqual(list((self.package / "lib").glob("*.bak")), [])

    def test_apply_backup_and_reapply_guard(self):
        with patch.object(patcher, "UPSTREAM_SHA256", self.digest):
            report = patcher.check_or_apply(self.package, apply=True)
            self.assertEqual(Path(report["backup"]).read_bytes(), self.source)
            rewritten = (self.package / "lib" / "index.js").read_bytes()
            self.assertEqual(patcher.sha256(rewritten), report["patched_sha256"])
            self.assertIn(patcher.PATCH_ID.encode(), rewritten)
            with self.assertRaisesRegex(patcher.PatchError, "SHA256"):
                patcher.check_or_apply(self.package, apply=True)
        self.assertEqual(len(list((self.package / "lib").glob("*.bak"))), 1)

    def test_verified_v1_upgrade(self):
        source = authored_source()
        with patch.object(patcher, "UPSTREAM_SHA256", patcher.sha256(source)):
            text = source.decode("utf-8")
            for old, new in patcher.V1_REPLACEMENTS:
                text = text.replace(old, new, 1)
            v1 = (f"// {patcher.V1_PATCH_ID}; upstream-sha256={patcher.UPSTREAM_SHA256}\n" + text).encode("utf-8")
            self.assertEqual(patcher.patch_source(v1), patcher.patch_source(source))
            with self.assertRaisesRegex(patcher.PatchError, "SHA256"):
                patcher.patch_source(v1 + b"\n// unexpected modification")

    def test_wrong_package_refused(self):
        (self.package / "package.json").write_text(json.dumps({"name": "wrong", "version": patcher.VERSION}), encoding="utf-8")
        with self.assertRaisesRegex(patcher.PatchError, "package name"):
            patcher.check_or_apply(self.package, apply=True)

    def test_atomic_replace_failure_preserves_source_and_backup(self):
        with patch.object(patcher, "UPSTREAM_SHA256", self.digest), patch.object(patcher.os, "replace", side_effect=OSError("simulated replace failure")):
            with self.assertRaisesRegex(OSError, "simulated"):
                patcher.check_or_apply(self.package, apply=True)
        self.assertEqual((self.package / "lib" / "index.js").read_bytes(), self.source)
        backups = list((self.package / "lib").glob("*.bak"))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_bytes(), self.source)
        self.assertEqual(list((self.package / "lib").glob(".index.js.*")), [])

    def test_revalidate_source_before_replace(self):
        original_inspect = patcher.inspect_package
        calls = []
        def inspect(directory):
            calls.append(True)
            if len(calls) == 2:
                (self.package / "lib" / "index.js").write_bytes(b"external concurrent update")
            return original_inspect(directory)
        with patch.object(patcher, "UPSTREAM_SHA256", self.digest), patch.object(patcher, "inspect_package", side_effect=inspect):
            with self.assertRaisesRegex(patcher.PatchError, "SHA256"):
                patcher.check_or_apply(self.package, apply=True)
        self.assertEqual((self.package / "lib" / "index.js").read_bytes(), b"external concurrent update")
        self.assertEqual(len(list((self.package / "lib").glob("*.bak"))), 1)

    def test_non_regular_source_refused(self):
        source = self.package / "lib" / "index.js"
        source.unlink()
        source.mkdir()
        with self.assertRaisesRegex(patcher.PatchError, "regular"):
            patcher.check_or_apply(self.package, apply=True)
        self.assertEqual(list((self.package / "lib").glob("*.bak")), [])

    def test_cli_dry_run_requires_explicit_apply(self):
        with patch.object(patcher, "UPSTREAM_SHA256", self.digest):
            self.assertEqual(patcher.main(["--package-dir", str(self.package)]), 0)
        self.assertEqual((self.package / "lib" / "index.js").read_bytes(), self.source)
        self.assertEqual(list((self.package / "lib").glob("*.bak")), [])

    def run_node(self, source, mode):
        if not shutil.which("node"):
            self.skipTest("node is needed for isolated JavaScript behavior tests")
        target = self.directory / "patched.js"
        target.write_text(source, encoding="utf-8")
        result = subprocess.run(["node", "-e", NODE_HARNESS, str(target), mode], stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, encoding="utf-8")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        print(result.stdout)

    def test_authored_isolated_runtime(self):
        self.run_node(patcher.REGION_REPLACEMENT, "authored")

    @unittest.skipUnless(os.environ.get("DSH_COMPACTION_SOURCE"), "set DSH_COMPACTION_SOURCE for exact installed-build integration")
    def test_real_upstream_runtime_and_guards(self):
        source = Path(os.environ["DSH_COMPACTION_SOURCE"]).read_bytes()
        patched = patcher.patch_source(source)
        v1_text = source.decode("utf-8")
        for old, new in patcher.V1_REPLACEMENTS:
            v1_text = v1_text.replace(old, new, 1)
        v1 = (f"// {patcher.V1_PATCH_ID}; upstream-sha256={patcher.UPSTREAM_SHA256}\n" + v1_text).encode("utf-8")
        self.assertEqual(patcher.patch_source(v1), patched)
        self.run_node(patched.decode("utf-8"), "full")
        (self.package / "lib" / "index.js").write_bytes(source)
        report = patcher.check_or_apply(self.package, apply=True)
        self.assertEqual(Path(report["backup"]).read_bytes(), source)
        self.assertEqual((self.package / "lib" / "index.js").read_bytes(), patched)


if __name__ == "__main__":
    unittest.main()
