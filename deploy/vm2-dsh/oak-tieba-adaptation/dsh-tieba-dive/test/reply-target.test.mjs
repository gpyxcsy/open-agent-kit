import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { resolveNotificationTarget } from '../lib/reply-target.mjs'
const at = {tid:'100000',pid:'200000',quotePid:'',isFloor:false}
test('top-level notification replies under that floor, not its quoted floor', async () => {
 assert.deepEqual(await resolveNotificationTarget({...at,isFloor:true,quotePid:'300000'},{}),{quoteId:'200000'})
})
test('sub notification preserves parent and child IDs', async () => {
 assert.deepEqual(await resolveNotificationTarget({...at,quotePid:'300000'},{}),{quoteId:'300000',subPostId:'200000'})
})
test('missing parent resolves through floor API before hot list', async () => {
 assert.deepEqual(await resolveNotificationTarget(at,{getFloorBySpid:async()=>({post:{id:300000,floor:7}})}),{quoteId:'300000',subPostId:'200000'})
})
test('floor API errors fall back to bounded lookup', async () => {
 assert.deepEqual(await resolveNotificationTarget(at,{getFloorBySpid:async()=>{throw Error('offline')},findFloorOfSubPost:async()=> '300000'}),{quoteId:'300000',subPostId:'200000'})
})
test('incorrect non-floor notification flag is corrected using actual thread floors', async () => {
 assert.deepEqual(await resolveNotificationTarget(at,{hotReplies:async()=>[{id:200000,floor:11}]}),{quoteId:'200000'})
})
test('actual floor list can resolve a child to its parent', async () => {
 assert.deepEqual(await resolveNotificationTarget(at,{hotReplies:async()=>[{id:300000,floor:3,subIds:[200000]}]}),{quoteId:'300000',subPostId:'200000'})
})
test('unresolved or ambiguous parents fail closed', async () => {
 await assert.rejects(resolveNotificationTarget(at,{getFloorBySpid:async()=>({post:{id:200000,floor:7}}),findFloorOfSubPost:async()=>''}),/不会改发主楼/)
 await assert.rejects(resolveNotificationTarget({...at,tid:'bad'},{}),/暂缓发送/)
})
test('mention handler has no main-floor fallback and uses resolved parent for quota', () => {
 const src=fs.readFileSync(new URL('../index.js',import.meta.url),'utf8')
 const handler=src.slice(src.indexOf("name: 'tieba_reply_mention'"),src.indexOf("name: 'tieba_run_round'"))
 assert.doesNotMatch(handler,/replyFloor\(/)
 assert.match(handler,/target\.quoteId/)
 assert.match(handler,/resolveNotificationTarget\(at, tieba\)/)
})
