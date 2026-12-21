#!/usr/bin/env node
/** Read-only installed-persistence audit: never mounts an Agent or transports. */
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
const require=createRequire('/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json');
const load=async p=>import(pathToFileURL(require.resolve(p)).href);
const [{Context},persistence,{Session,SessionId},{TokenMeter},{currentSessionMessageProjections}]=await Promise.all([load('@deepseek-ai/cordis'),load('@deepseek-ai/dsh-session-persistence-jsonl'),load('@deepseek-ai/dsh-session'),load('@deepseek-ai/dsh-token-meter'),load('@deepseek-ai/dsh-session-format-catalog/message-projections')]);
const ctx=new Context(),mounted=ctx.plugin(persistence,{root:process.argv[2]});await mounted.await();let handle;
try{
 const id=SessionId(process.argv[3]);handle=await ctx.sessionPersistence.open(id,'read');const stored=await handle.read();const session=Session.fromRestore(id,stored.events,handle.header,handle.inheritedEventCount,stored.eventState,currentSessionMessageProjections);
 const meter=Object.create(TokenMeter.prototype);meter.states=new WeakMap();meter.ctx={get:()=>undefined};
 const events=session.snapshotEvents();
 const pick=e=>({seq:e.seq,type:e.type,...Object.fromEntries(Object.entries(e).filter(([k])=>!['data','seq','type'].includes(k))),data:e.type==='assistant/message'?{turn:e.data.turn,step:e.data.step,usage:e.data.usage}:e.type.startsWith('compaction/')?Object.fromEntries(['compactionId','turn','trigger','shadowedRange','shadowedSeqs','shadowedTokenCount','usage','error'].filter(k=>e.data[k]!==undefined).map(k=>[k,e.data[k]])):e.type==='request/header'?{config:e.data.header?.config,reason:e.data.reason}:e.type==='system/request-context'?e.data:{turn:e.data?.turn,step:e.data?.step,reason:e.data?.reason}});
 const measurement=meter.measure(session);
 if(process.argv[4])for(const seq of process.argv[4].split(',').map(Number)){
  const prefix=events.filter(e=>e.seq<=seq);const restored=Session.fromRestore(id,prefix,handle.header,handle.inheritedEventCount,undefined,currentSessionMessageProjections);const m=meter.measure(restored);
  console.log(JSON.stringify({checkpointSeq:seq,time:prefix.at(-1)?.time,totalTokens:m.totalTokens,surfaceTokens:m.surfaceTokens,nodes:m.nodes.length,baseline:m.baseline}));
 }
 console.log(JSON.stringify({session:id,eventCount:events.length,eventKeys:Object.keys(events[0]??{}),header:session.requestHeader()?.config,requestContext:session.requestContext(),measurement:{totalTokens:measurement.totalTokens,surfaceTokens:measurement.surfaceTokens,baseline:measurement.baseline},summaryCount:events.filter(e=>e.type==='compaction/summary').length,compactions:events.filter(e=>e.type.startsWith('compaction/')).map(pick),recent:events.filter(e=>['assistant/message','request/header','turn/start','turn/end','request/context'].includes(e.type)).slice(-85).map(pick)},null,2));
}finally{await handle?.close();await mounted.dispose();}
