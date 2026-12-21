#!/usr/bin/env node
/** VM135 maintenance: installed persistence API, exclusive writer for --apply;
 * no Agent loop, public tool, bot transport or scheduler is mounted. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
const require=createRequire('/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json');
const load=async p=>import(pathToFileURL(require.resolve(p)).href);
const args=new Map();for(let i=2;i<process.argv.length;i++){const a=process.argv[i];if(a==='--apply'||a==='--detached')args.set(a,true);else args.set(a,process.argv[++i]);}
assert.ok(!(args.has('--apply')&&args.has('--detached')),'--apply and --detached are mutually exclusive');
const sha=x=>createHash('sha256').update(x).digest('hex');
const [{Context},persistence,{Session,SessionId},{TokenMeter},{currentSessionMessageProjections}]=await Promise.all([load('@deepseek-ai/cordis'),load('@deepseek-ai/dsh-session-persistence-jsonl'),load('@deepseek-ai/dsh-session'),load('@deepseek-ai/dsh-token-meter'),load('@deepseek-ai/dsh-session-format-catalog/message-projections')]);
const ctx=new Context();const mounted=ctx.plugin(persistence,{root:args.get('--root')});await mounted.await();
let handle;
try{
 const id=SessionId(args.get('--session'));handle=await ctx.sessionPersistence.open(id,args.has('--apply')?'write':'read');
 const stored=await handle.read();
 const session=Session.fromRestore(id,stored.events,handle.header,handle.inheritedEventCount,stored.eventState,currentSessionMessageProjections);
 const meter=Object.create(TokenMeter.prototype);meter.states=new WeakMap();meter.ctx={get:()=>undefined};
 const m=meter.measure(session);const events=session.snapshotEvents();
 console.log(JSON.stringify({eventTypes:[...new Set(events.map(e=>e.type))],routeMetadata:session.requestContext(),headerKeys:Object.keys(session.requestHeader()??{})}));
 const header=session.requestHeader();
 const report={session:id,root:args.get('--root'),readOnly:!args.has('--apply'),storedCount:stored.events.length,restoredCount:events.length,headerConfig:header?.config,modelEvents:events.filter(e=>/model|capacity/.test(e.type)).slice(-3).map(e=>({type:e.type,data:e.data})),measurement:{totalTokens:m.totalTokens,surfaceTokens:m.surfaceTokens,baseline:m.baseline,surfaceDeltaTokens:m.surfaceDeltaTokens,nodes:m.nodes.length,systemTokens:m.nodes[0]?.tokens},summaryCount:events.filter(e=>e.type==='compaction/summary').length,compactionEvents:events.filter(e=>e.type.startsWith('compaction/')).slice(-9).map(e=>({seq:e.seq,type:e.type,data:{compactionId:e.data.compactionId,turn:e.data.turn,shadowedRange:e.data.shadowedRange,shadowedSeqs:e.data.shadowedSeqs,shadowedTokenCount:e.data.shadowedTokenCount,error:e.data.error,usage:e.data.usage}})),lastEvents:events.slice(-8).map(e=>({seq:e.seq,type:e.type})),lastUsage:events.filter(e=>e.type==='assistant/message'&&e.data.usage).slice(-1).map(e=>({seq:e.seq,usage:e.data.usage})),originalEventsHash:sha(JSON.stringify(stored.events))};
 if(args.has('--apply')||args.has('--detached')){
  const [{BasicCompactionEngine},llm,pi,{LocalAttachmentStore}]=await Promise.all([load('@deepseek-ai/dsh-compaction-basic'),load('@deepseek-ai/dsh-llm'),load('@deepseek-ai/dsh-llm-pi-ai'),load('@deepseek-ai/dsh-attachment-local')]);
  const yaml=require('yaml');
  const composed=fs.readFileSync(args.get('--composed-config'),'utf8');
  // Only parse the plain provider block; never evaluate the dump's !!js values.
  const start=composed.indexOf('    providers:\n');assert.ok(start>=0);
  const tail=composed.slice(start);const stop=tail.search(/\n[^ #\n]/);const block=tail.slice(0,stop<0?undefined:stop);
  const providers=yaml.parse(block.trimStart()).providers;
  const home=path.dirname(args.get('--root'));const values={...process.env};
  for(const entry of fs.readFileSync(args.get('--service-env'),'utf8').split('\0')){const i=entry.indexOf('=');if(i>0)values[entry.slice(0,i)]=entry.slice(i+1);}
  let creds={};try{creds=yaml.parse(fs.readFileSync(path.join(home,'.credentials.yaml'),'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
  ctx.provide('credentials',{resolve:async ref=>{const hit=creds.refs?.[ref];const value=values[ref]??(typeof hit==='string'?hit:hit?.value);return value===undefined?undefined:{value};},readRecord:async()=>undefined,listRecords:async()=>[]});
  const llmMount=ctx.plugin(llm.LlmRuntime);await llmMount.await();
  const attachmentMount=ctx.plugin(LocalAttachmentStore,{dshHome:home});await attachmentMount.await();
  const piMount=ctx.plugin(pi,{providers});await piMount.await();
  const info=await ctx.llm.resolveModelInfo(header.config.provider,header.config.model);
  assert.equal(info.context.contextWindow,session.requestContext().contextWindow,'use verified actual model window');
  let engineConfig={auto:true,thresholdRatio:Number(args.get('--threshold')),retainRatio:.08,headroomTokens:16384,maxTokens:4096};
  if(args.has('--detached')){
   // Extract only plain scoped config; never evaluate the dump's !!js values.
   const marker='- id: preset-'+(args.get('--preset')??'standard')+'\n';const ps=composed.indexOf(marker);assert.ok(ps>=0,'actual scoped preset exists');
   const pt=composed.slice(ps);const pe=pt.indexOf('\n- id: ',1);const pb=pt.slice(0,pe<0?undefined:pe);
   const match=pb.match(/name: '@deepseek-ai\/dsh-compaction-basic'\n( +)config:\n((?:\1  [^\n]*\n)+)/);assert.ok(match,'actual scoped compaction config exists');
   engineConfig=yaml.parse(match[2]);assert.equal(engineConfig.auto??true,true);assert.equal(engineConfig.thresholdRatio,Number(args.get('--threshold')),'actual preset threshold, not lowered test threshold');assert.equal(engineConfig.retainRatio,.08);
  }
  report.engineConfig=engineConfig;const thresholdTokens=Math.floor(Math.min(info.context.contextWindow*engineConfig.thresholdRatio,info.context.contextWindow-(header.config.maxTokens??info.defaultMaxTokens??0)-(engineConfig.headroomTokens??65536)));
  const autoCalls=[];const engineCtx=ctx.extend({tokenMeter:meter});
  const engine=new BasicCompactionEngine(engineCtx,engineConfig);
  const originalCompact=engine.compactIfNeeded.bind(engine);engine.compactIfNeeded=async(...x)=>{console.log(JSON.stringify({stage:'compactIfNeeded-enter',trigger:x[1]}));try{const r=await originalCompact(...x);console.log(JSON.stringify({stage:'compactIfNeeded-exit',result:r===null?'null':'summary'}));return r;}catch(e){console.error('MAINTENANCE_COMPACTION_ERROR',e.name);throw e;}};
  let calls=0;const realStream=ctx.llm.stream.bind(ctx.llm);
  ctx.llm.stream=async function*(options){calls++;assert.equal(calls,1,'exactly one auxiliary model request');assert.equal(options.purpose,'compaction','only auxiliary compaction request allowed');yield*realStream(options);};
  const turn=Math.max(0,...events.filter(e=>e.type==='turn/start').map(e=>e.data.turn))+1;
  assert.equal(events.filter(e=>e.type==='turn/start').length,events.filter(e=>e.type==='turn/end').length,'idle closed session required');
  session.append('turn/start',{turn});
  if(args.has('--detached')){
   report.detached={sourceReadOnly:true,sourceTokens:m.totalTokens,thresholdTokens,syntheticNodes:0};
   while(meter.measure(session).totalTokens<thresholdTokens+1024){
    assert.ok(report.detached.syntheticNodes++<100,'bounded detached synthetic growth');
    session.append('user/message',llm.createUserMessage({content:[{type:'text',text:'Detached verification observation. The public transport is absent. Retain evidence and do not send any message. '.repeat(30)}],source:{type:'human'}}),{surfaceOp:'append'});
   }
  }
  const oldTail=session.surface.nodes.at(-1);const oldTailEvent=JSON.stringify(session.eventAt(oldTail));
  const before=meter.measure(session);console.log(JSON.stringify({stage:'pre-trigger',tokens:before.totalTokens,threshold:thresholdTokens,hooks:ctx.events._hooks['agent/pre-step']?.length}));const oldSummaries=events.filter(e=>e.type==='compaction/summary').length;
  try{
   // Dispatch the installed automatic middleware, but never execute a step/model
   // response or public tool. This is the real agent/pre-step trigger seam.
   const fakeAgent={session,options:header.config};
   await engineCtx.waterfall('agent/pre-step',{agent:fakeAgent,signal:AbortSignal.timeout(240000)},async()=>{autoCalls.push('first-next');});
   const after=meter.measure(session);const nextCalls=calls;
   await engineCtx.waterfall('agent/pre-step',{agent:fakeAgent,signal:AbortSignal.timeout(20000)},async()=>{autoCalls.push('second-next');});
   assert.equal(calls,nextCalls,'next step must not recompact');assert.equal(calls,1,'auto trigger must summarize');
   const updated=session.snapshotEvents();const added=updated.filter(e=>e.type==='compaction/summary').slice(oldSummaries);assert.equal(added.length,1);
   const selected=new Set(added[0].data.shadowedSeqs);const tailTokens=before.nodes.filter((n,i)=>i>0&&!selected.has(n.seq)).reduce((s,n)=>s+n.tokens,0);
   const minimumTail=Math.floor((info.context.contextWindow-(header.config.maxTokens??info.defaultMaxTokens??0))*.08);
   assert.ok(tailTokens>=minimumTail);assert.ok(session.surface.nodes.includes(oldTail));assert.equal(JSON.stringify(session.eventAt(oldTail)),oldTailEvent);
   assert.equal(sha(JSON.stringify(updated.slice(0,stored.events.length))),report.originalEventsHash);
   assert.ok(after.totalTokens<thresholdTokens);
   report.applied={beforeTokens:before.totalTokens,afterTokens:after.totalTokens,beforeSurfaceTokens:before.surfaceTokens,afterSurfaceTokens:after.surfaceTokens,baseline:after.baseline,modelCalls:calls,summaryCountBefore:oldSummaries,summaryCountAfter:oldSummaries+1,retainedTailTokens:tailTokens,minimumTailTokens:minimumTail,shadowedSeqs:added[0].data.shadowedSeqs,summarySeq:added[0].seq,rawTailPreserved:true,originalPrefixPreserved:true,nextAutoStepNoSummary:true,automaticMiddlewareContinuations:autoCalls};
  }finally{session.append('turn/end',{turn,reason:{kind:'completed'}});}
  if(!args.has('--detached')){await handle.append(session.snapshotEvents(stored.events.length));await handle.flush();}
  const reread=await handle.read();assert.equal(sha(JSON.stringify(reread.events.slice(0,stored.events.length))),report.originalEventsHash);report.persistedCount=reread.events.length;if(args.has('--detached')){assert.equal(sha(JSON.stringify(reread.events)),report.originalEventsHash,'read-only source unchanged');report.detached.sourceEventsUnchanged=true;report.detached.sourceCountBefore=stored.events.length;report.detached.sourceCountAfter=reread.events.length;}
  await piMount.dispose();await attachmentMount.dispose();await llmMount.dispose();
 }
 const {Service}=await load('@deepseek-ai/cordis');const defs=new Map();const wireMeter=Object.create(TokenMeter.prototype);wireMeter.states=new WeakMap();wireMeter.ctx={sessionProjections:{register:async def=>{defs.set(def.key,def);return{stateOf:()=>undefined};}},on:()=>{},get:()=>undefined};await wireMeter[Service.init]();const def=defs.get('contextPressure');let state=def.init();for(const event of session.snapshotEvents())state=def.apply(state,event);report.guiContext=def.wire.view(state);assert.equal(report.guiContext.projectedTokens,meter.measure(session).totalTokens);def.stateSchema.parse(state);
 console.log(JSON.stringify(report,null,2));
}finally{await handle?.close();await mounted.dispose();}
