import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
const src=fs.readFileSync(new URL('../index.js',import.meta.url),'utf8')
test('stop route leaves running state to completion handler',()=>{
 const body=src.slice(src.indexOf("if (sub === '/run/stop'"),src.indexOf("if (sub === '/sessions/reset'"))
 assert.match(body,/stopRound\(\)/)
 assert.doesNotMatch(body,/roundRunning = false|collecting = false|endRound\(\)/)
})
test('status polling cannot clear a live runner due to missing heartbeat',()=>{
 assert.match(src,/roundRunning && !isRunning\(\) && !roundAlive/)
 assert.match(src,/roundRunning && !isRunning\(\) && stNow.round/)
})
