import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { runRound, stopRound, isRunning, startHeartbeat } from '../lib/runner.mjs'

const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(fn) {
 const deadline = Date.now()+5000
 while (!fn()) { if(Date.now()>deadline) throw Error('fixture startup timed out'); await pause(20) }
}
test('stop exit-zero is interrupted; reentry blocked until close; later task heartbeat survives', {skip:process.platform==='win32'}, async () => {
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'tieba-lifecycle-'));const old=process.env.DSH_HOME;process.env.DSH_HOME=home
 const child=path.join(home,'fixture.mjs');const ready=path.join(home,'ready');const hb=path.join(home,'tieba-duty','hb.json')
 fs.writeFileSync(child,`#!/usr/bin/env node\nimport fs from 'node:fs';\nprocess.on('SIGTERM',()=>setTimeout(()=>process.exit(0),200));\nfs.writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000);\n`);fs.chmodSync(child,0o700)
 try {
  const pending=runRound({dshBin:child,customPrompt:'fixture',roundId:'old',timeoutMs:5000})
  await until(()=>fs.existsSync(ready));assert.equal(isRunning(),true)
  assert.equal(stopRound().ok,true);assert.equal(isRunning(),true)
  const blocked=await runRound({dshBin:child,customPrompt:'must not start'})
  assert.equal(blocked.ok,false);assert.equal(blocked.errorCode,'ROUND_BUSY');assert.match(blocked.error,/停止清理/)
  const result=await pending
  assert.equal(result.ok,false);assert.equal(result.code,0);assert.equal(result.errorCode,'INTERRUPTED');assert.equal(isRunning(),false)
  fs.writeFileSync(hb,JSON.stringify({pid:process.pid,roundId:'new',at:Date.now()}))
  await pause(3200);assert.equal(JSON.parse(fs.readFileSync(hb)).roundId,'new')
 } finally {stopRound();if(old===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=old;fs.rmSync(home,{recursive:true,force:true})}
})
test('heartbeat stop cannot unlink another round heartbeat', () => {
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'tieba-hb-owner-'));const old=process.env.DSH_HOME;process.env.DSH_HOME=home
 const stop=startHeartbeat('old')
 try {
  const hb=path.join(home,'tieba-duty','hb.json');fs.writeFileSync(hb,JSON.stringify({pid:process.pid,roundId:'new',at:Date.now()}));stop()
  assert.equal(JSON.parse(fs.readFileSync(hb)).roundId,'new')
 } finally {stop();if(old===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=old;fs.rmSync(home,{recursive:true,force:true})}
})
