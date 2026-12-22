#!/usr/bin/env node
/** Offline idle-only recovery: default check, --apply explicitly backs up then
 * appends via installed persistence. No Agent runtime, scheduler, bot or tool.
 * Owner must first release the session writer; never use concurrent live state.
 * --service-env names a private NUL-separated /proc/PID/environ snapshot.
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
const args=new Map();
for(let i=2;i<process.argv.length;i++){
 const name=process.argv[i];
 assert.ok(['--apply','--exclusive-owner-ack','--root','--session','--session-file','--provider-config','--service-env','--install-dir','--summarizer-provider','--summarizer-model'].includes(name),'unknown argument');
 if(name==='--apply'||name==='--exclusive-owner-ack')args.set(name,true);
 else{assert.ok(process.argv[i+1]&&!process.argv[i+1].startsWith('--'),'missing argument');args.set(name,process.argv[++i]);}
}
const required=k=>{assert.ok(args.get(k),`required ${k}`);return args.get(k)};
const install=args.get('--install-dir')??'/usr/local/lib/node_modules/@deepseek-ai/dsh';
const require=createRequire(path.join(install,'package.json'));
const load=async p=>import(pathToFileURL(require.resolve(p)).href);
const sha=x=>createHash('sha256').update(x).digest('hex');
const [{Context},persistence,{Session,SessionId},{TokenMeter},{currentSessionMessageProjections}]=await Promise.all([load('@deepseek-ai/cordis'),load('@deepseek-ai/dsh-session-persistence-jsonl'),load('@deepseek-ai/dsh-session'),load('@deepseek-ai/dsh-token-meter'),load('@deepseek-ai/dsh-session-format-catalog/message-projections')]);
const id=required('--session'),root=fs.realpathSync(required('--root'));
assert.match(id,/^session-[0-9a-f-]{36}$/);
const ctx=new Context();const mounted=ctx.plugin(persistence,{root});await mounted.await();let handle;
try{
 if(args.has('--apply'))assert.equal(args.get('--exclusive-owner-ack'),true,'owner must release writer and queued wakes first');
 handle=await ctx.sessionPersistence.open(SessionId(id),args.has('--apply')?'write':'read');
 const stored=await handle.read();
 const session=Session.fromRestore(SessionId(id),stored.events,handle.header,handle.inheritedEventCount,stored.eventState,currentSessionMessageProjections);
 const meter=Object.create(TokenMeter.prototype);meter.states=new WeakMap();meter.ctx={get:()=>undefined};
 const before=meter.measure(session),original=sha(JSON.stringify(stored.events));
 const events=session.snapshotEvents();
 // Check latest chronological markers, not counts: seeded histories may differ.
 const latest=(start,end)=>[...events].reverse().find(e=>e.type===start||e.type===end)?.type;
 assert.notEqual(latest('turn/start','turn/end'),'turn/start','session has an open turn; do not fabricate an end');
 assert.notEqual(latest('compaction/start','compaction/end'),'compaction/start','unmatched compaction lock; investigate first');
 const route=session.requestHeader()?.config;assert.ok(route);
 const report={session:id,readOnly:!args.has('--apply'),provider:route.provider,model:route.model,contextWindow:session.requestContext()?.contextWindow,beforeTokens:before.totalTokens,originalEventCount:stored.events.length};
 if(!args.has('--apply')){console.log(JSON.stringify(report));}
 else{
  const source=fs.realpathSync(required('--session-file'));
  assert.equal(path.basename(source),'session.v4.jsonl.zstd');assert.equal(path.basename(path.dirname(source)),id);
  assert.ok(source.startsWith(root+path.sep),'source must be inside persistence root');
  assert.ok(fs.lstatSync(source).isFile());
  const backup=source+'.oak-v4-recovery.'+new Date().toISOString().replace(/[:.]/g,'-')+'.bak';
  fs.copyFileSync(source,backup,fs.constants.COPYFILE_EXCL);
  const backupFd=fs.openSync(backup,'r');try{fs.fsyncSync(backupFd);}finally{fs.closeSync(backupFd);}
  fs.chmodSync(backup,0o600);assert.equal(sha(fs.readFileSync(source)),sha(fs.readFileSync(backup)));
  report.backup=backup;report.backupSha256=sha(fs.readFileSync(backup));
  const engineSource=fs.readFileSync(require.resolve('@deepseek-ai/dsh-compaction-basic'),'utf8');
  assert.equal(sha(engineSource),'3100e028247c8e3e8cca493a779a3d449bda4a8ade64287fbddf29cdf48d824b','exact checked v4 patch required');
  const yaml=require('yaml');const doc=yaml.parse(fs.readFileSync(required('--provider-config'),'utf8'));
  const found=[];const walk=x=>{if(Array.isArray(x))x.forEach(walk);else if(x&&typeof x==='object'){if(x.providers)found.push(x.providers);Object.values(x).forEach(walk)}};walk(doc);
  assert.equal(found.length,1,'provider configuration must have one plain providers block');
  const values={...process.env};for(const entry of fs.readFileSync(required('--service-env'),'utf8').split('\0')){const i=entry.indexOf('=');if(i>0)values[entry.slice(0,i)]=entry.slice(i+1);}
  const home=path.dirname(root);let creds={};try{creds=yaml.parse(fs.readFileSync(path.join(home,'.credentials.yaml'),'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
  ctx.provide('credentials',{resolve:async ref=>{const hit=creds.refs?.[ref],value=values[ref]??(typeof hit==='string'?hit:hit?.value);return value===undefined?undefined:{value}},readRecord:async()=>undefined,listRecords:async()=>[]});
  const [{BasicCompactionEngine},llm,pi,{LocalAttachmentStore}]=await Promise.all([load('@deepseek-ai/dsh-compaction-basic'),load('@deepseek-ai/dsh-llm'),load('@deepseek-ai/dsh-llm-pi-ai'),load('@deepseek-ai/dsh-attachment-local')]);
  const mounts=[];
  try{
   for(const [plugin,config]of [[llm.LlmRuntime,undefined],[LocalAttachmentStore,{dshHome:home}],[pi.default??pi,{providers:found[0]}]]){const m=ctx.plugin(plugin,config);mounts.push(m);await m.await();}
   const info=await ctx.llm.resolveModelInfo(route.provider,route.model);assert.equal(info.context.contextWindow,report.contextWindow,'actual model and stored window must agree');
   const sumProvider=args.get('--summarizer-provider')??'';const sumModel=args.get('--summarizer-model')??'';
   assert.equal(Boolean(sumProvider),Boolean(sumModel),'summarizer provider and model must be set together');
   const engineCtx=ctx.extend({tokenMeter:meter});const engine=new BasicCompactionEngine(engineCtx,{auto:false,thresholdRatio:.25,retainRatio:.08,headroomTokens:16384,maxTokens:4096,summarizationProvider:sumProvider,summarizationModel:sumModel});
   let calls=0;const stream=ctx.llm.stream.bind(ctx.llm);ctx.llm.stream=async function*(o){assert.equal(o.purpose,'compaction');assert.ok(++calls<=16,'8 chunks times 2 fresh attempts');yield*stream(o)};
   const oldTail=session.surface.nodes.at(-1),tailEvent=JSON.stringify(session.eventAt(oldTail));
   const turn=Math.max(0,...events.filter(e=>e.type==='turn/start').map(e=>e.data.turn))+1;
   session.append('turn/start',{turn});
   let failure;
   try{await engine.compactPressure({session,options:route},session.requestHeader(),AbortSignal.timeout(240000),true);}catch(e){failure=e;}
   finally{
    session.append('turn/end',{turn,reason:{kind:'completed'}});
    assert.equal(sha(JSON.stringify(session.snapshotEvents().slice(0,stored.events.length))),original,'original log prefix must remain exact');
    assert.ok(session.surface.nodes.includes(oldTail),'recent tail must survive');assert.equal(JSON.stringify(session.eventAt(oldTail)),tailEvent);
    // Persist successful chunks even if a later chunk failed; original events
    // remain intact. Never allow a failed attempt to masquerade as a checkpoint.
    await handle.append(session.snapshotEvents(stored.events.length));await handle.flush();
   }
   const after=meter.measure(session),reread=await handle.read();
   assert.equal(sha(JSON.stringify(reread.events.slice(0,stored.events.length))),original);
   Object.assign(report,{afterTokens:after.totalTokens,modelCalls:calls,originalLogPreserved:true,rawTailPreserved:true,belowThreshold:after.totalTokens<Math.min(report.contextWindow*.25,report.contextWindow-(route.maxTokens??info.defaultMaxTokens??0)-16384)});
   console.log(JSON.stringify(report));
   if(failure)throw failure;
   assert.equal(report.belowThreshold,true,'not recovered: do not resume owner');
  }finally{for(const m of mounts.reverse())await m.dispose();}
 }
}finally{await handle?.close();await mounted.dispose();}
