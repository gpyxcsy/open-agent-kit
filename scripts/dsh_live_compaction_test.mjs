#!/usr/bin/env node
/** Deterministic installed-runtime regressions. No HTTP, plugins, public tools. */
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
const require=createRequire('/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json');
const load=async p=>import(pathToFileURL(require.resolve(p)).href);
const [{Session,SessionId},{TokenMeter},llm,{BasicCompactionEngine}]=await Promise.all([load('@deepseek-ai/dsh-session'),load('@deepseek-ai/dsh-token-meter'),load('@deepseek-ai/dsh-llm'),load('@deepseek-ai/dsh-compaction-basic')]);
const session=Session.create(SessionId('oak-calibration-regression'));
const header={config:{provider:'fixture',model:'fixed',maxTokens:1024},tools:[{name:'keep_tool_fixed',description:'Never executed',parameters:{type:'object',properties:{}}}]};
session.append('turn/start',{turn:1});session.append('step/start',{turn:1,step:0});
session.append('system/message',{turn:1,step:0,message:llm.createSystemMessage('Keep the system fixed.')},{surfaceOp:'append'});
session.append('request/header',{header,reason:'initial'});
const old=session.append('user/message',llm.createUserMessage({content:[{type:'text',text:'old history '.repeat(4000)}],source:{type:'human'}}),{surfaceOp:'append'});
const meter=Object.create(TokenMeter.prototype);meter.states=new WeakMap();meter.ctx={get:()=>undefined};
// Valid assistant streams are encoded by the same installed factory used by runtime.
const chunks=[{type:'block-start',index:0,blockType:'text'},{type:'text-delta',index:0,text:'done'},{type:'block-end',index:0,block:{type:'text',text:'done'}},{type:'finish',reason:{kind:'stop'}}];
const a=llm.createAssistantMessage({content:[{type:'text',text:'done'}]});
// Obtain storage shape from the public accumulator rather than inventing it.
const acc=new llm.AssistantStreamAccumulator();for(const [time,chunk] of chunks.entries())acc.push({time,chunk});
const stream=acc.snapshot?.()??chunks;
const assistantData={turn:1,step:0,message:a,stream,usage:{inputTokens:100000,outputTokens:10}};
session.append('assistant/message',assistantData,{surfaceOp:'append'});
session.append('step/end',{turn:1,step:0});session.append('turn/end',{turn:1,reason:{kind:'completed'}});
const before=meter.measure(session);assert.equal(before.baseline.kind,'usage');assert.ok(before.nodes.find(n=>n.seq===old.seq).tokens>before.nodes.find(n=>n.seq===old.seq).heuristicTokens);
assert.deepEqual(meter.measure(session),before,'repeated measures are idempotent');
const replacement=session.append('user/message',llm.createUserMessage({content:[{type:'text',text:'compact checkpoint'}],source:{type:'human'}}),{surfaceOp:{op:'replace',startSeq:old.seq,endSeq:old.seq},sourceEventSeqs:[old.seq]});
const after=meter.measure(session);assert.equal(after.baseline.kind,'estimated');assert.ok(after.totalTokens<before.totalTokens*.1,'replace removes calibrated pressure, not just heuristic tokens');assert.ok(after.totalTokens>after.nodes.reduce((s,n)=>s+n.tokens,0),'tool fixed cost survives');assert.deepEqual(meter.measure(session),after);
const tail=session.append('user/message',llm.createUserMessage({content:[{type:'text',text:'new raw tail '.repeat(100)}],source:{type:'human'}}),{surfaceOp:'append'});const tailMeasure=meter.measure(session);const n=tailMeasure.nodes.find(n=>n.seq===tail.seq);assert.ok(n.tokens>n.heuristicTokens,'new tail uses matching provider calibration');
const changed=meter.measure(session,{config:{provider:'different-route',model:'other'}});assert.equal(changed.baseline.kind,'estimated');assert.equal(changed.nodes.find(n=>n.seq===tail.seq).tokens,n.heuristicTokens,'route change rejects old calibration');
session.append('turn/start',{turn:2});session.append('step/start',{turn:2,step:0});session.append('assistant/message',{...assistantData,turn:2,usage:{inputTokens:6000,outputTokens:10}},{surfaceOp:'append'});session.append('step/end',{turn:2,step:0});session.append('turn/end',{turn:2,reason:{kind:'completed'}});
const refreshed=meter.measure(session);assert.equal(refreshed.baseline.kind,'usage');assert.equal(refreshed.baseline.tokens,6010);assert.ok(refreshed.totalTokens>=6010&&refreshed.totalTokens<6030,'new usage replaces old calibration');
const {Service}=await load('@deepseek-ai/cordis');const definitions=new Map();const registered=Object.create(TokenMeter.prototype);registered.states=new WeakMap();registered.ctx={sessionProjections:{register:async def=>{definitions.set(def.key,def);return{stateOf:()=>undefined};}},on:()=>{},get:()=>undefined};await registered[Service.init]();const wire=definitions.get('contextPressure');let wireState=wire.init();for(const event of session.snapshotEvents())wireState=wire.apply(wireState,event);const wireValue=wire.wire.view(wireState);assert.equal(wireValue.projectedTokens,meter.measure(session).totalTokens,'GUI current occupancy uses exactly same price as automatic trigger');assert.equal(wireValue.pressureTokens,6000,'historical provider input remains an untouched fact');wire.stateSchema.parse(wireState);
console.log(JSON.stringify({ok:true,wireValue,checks:['repeat measure idempotent','replace invalidates absolute provider anchor','fixed tools retained','new tail calibrated','route mismatch uncalibrated','new provider usage refreshes anchor'],before:before.totalTokens,after:after.totalTokens,refreshed:refreshed.totalTokens},null,2));
