import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {runRound,readSessionMap,writeSessionMap,clearSessionMap} from '../lib/runner.mjs'

test('bar session map is durable and explicit reset clears it', () => {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'tieba-bar-map-'));const old=process.env.DSH_HOME;process.env.DSH_HOME=root
 try{
  writeSessionMap({barSessions:{'哲学':'session-one','经济':'session-two'},threads:{}})
  assert.deepEqual(readSessionMap().barSessions,{'哲学':'session-one','经济':'session-two'})
  assert.deepEqual(clearSessionMap().barSessions,{})
  assert.deepEqual(readSessionMap().barSessions,{})
 }finally{if(old===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=old;fs.rmSync(root,{recursive:true,force:true})}
})

test('bar patrol and follow-ups reuse one session; errors do not fork sessions', {skip:process.platform==='win32'}, async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'tieba-bar-run-'));const old=process.env.DSH_HOME;process.env.DSH_HOME=root
 try{
  const bin=path.join(root,'fake-dsh.mjs'),capture=path.join(root,'args.json'),failure=path.join(root,'failure')
  fs.writeFileSync(bin,`#!/usr/bin/env node\nimport fs from 'node:fs';const a=process.argv.slice(2);fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify(a));const j=a.indexOf('--session-id');const id=j>=0?a[j+1]:'session-'+Date.now();console.log(JSON.stringify({type:'start',sessionId:id}));if(fs.existsSync(${JSON.stringify(failure)})){console.error(fs.readFileSync(${JSON.stringify(failure)},'utf8'));process.exitCode=1;}\n`)
  fs.chmodSync(bin,0o700)
  const run=options=>runRound({dshBin:bin,timeoutMs:3000,...options})
  assert.equal((await run({barKw:'哲学'})).ok,true)
  const one=readSessionMap().barSessions['哲学'];assert.ok(one)
  assert.equal((await run({threadId:'123',threadKw:'哲学',perThreadSession:true})).sessionId,one)
  assert.ok(JSON.parse(fs.readFileSync(capture)).includes(one))
  assert.equal((await run({barKw:'经济'})).ok,true)
  const two=readSessionMap().barSessions['经济'];assert.ok(two);assert.notEqual(one,two)
  for(const error of ['SERVER','TRANSPORT','CONTEXT_WINDOW_EXCEEDED','SESSION_LOCKED']){
   fs.writeFileSync(failure,error==='SESSION_LOCKED'?'session "fixture" is already owned by an active write handle':`dsh: ${error}: synthetic failure`)
   const result=await run({barKw:'哲学'});assert.equal(result.ok,false);assert.equal(result.errorCode,error)
   assert.deepEqual(readSessionMap().barSessions,{'哲学':one,'经济':two})
  }
  assert.equal(readSessionMap().patrolSessionId,'');assert.equal(readSessionMap().followUpSessionId,'');assert.deepEqual(readSessionMap().threads,{})
 }finally{if(old===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=old;fs.rmSync(root,{recursive:true,force:true})}
})
