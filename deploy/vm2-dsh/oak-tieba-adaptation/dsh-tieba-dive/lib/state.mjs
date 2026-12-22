/**
 * lib/state.mjs —— 运行状态（已读去重 / 今天回了几条 / 今天签到了没）
 * 放在 $DSH_HOME/tieba-duty/state.json，不进插件包、卸载不删。
 */
import fs from 'node:fs'
import path from 'node:path'
import { homeDir } from './tieba.js'

export const stateFile = () => path.join(homeDir(), 'state.json')
export const auditFile = () => path.join(homeDir(), 'audit.jsonl')
import { localToday } from './time.mjs'
export const today = () => localToday()

/** Read-only audit projection; a damaged line never hides later valid records. */
export function replyAuditRows({ includeDenies = false } = {}) {
  let lines
  try { lines = fs.readFileSync(auditFile(), 'utf8').split(/\r?\n/) } catch { return [] }
  return lines.flatMap(line => {
    try {
      const row = JSON.parse(line)
      const at = typeof row.at === 'number' ? row.at : Date.parse(row.at)
      const sent = row.kind === 'reply' && row.result?.ok === true
      const denied = includeDenies && row.kind === 'reply-denied'
      return (sent || denied) && row.kw && Number.isFinite(at)
        ? [{ kw: row.kw, at, ...(denied ? { reasonCode: row.reasonCode } : {}) }] : []
    } catch { return [] }
  })
}

export function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
    return {
      date: s.date || '',
      replies: Number(s.replies) || 0,
      subReplies: Number(s.subReplies) || 0,
      mentionReplies: Number(s.mentionReplies) || 0,
      mentionReplied: s.mentionReplied || {},
      subReplied: s.subReplied || {},     // { subId: timestamp } 已回过的楼中楼评论 ID
      floorFollowUps: s.floorFollowUps || {}, // { 'tid:pid': count } 每帖每楼累计追问次数（不占当天主楼限额）
      lastReplyAt: Number(s.lastReplyAt) || 0,
      barLastReplyAt: s.barLastReplyAt && typeof s.barLastReplyAt === 'object' && !Array.isArray(s.barLastReplyAt) ? s.barLastReplyAt : {},
      barOrderCursor: Number(s.barOrderCursor) || 0,
      signed: s.signed || {},   // { 吧名: 'YYYY-MM-DD' }
      seen: s.seen || {},       // { 帖子id: 时间戳 }
      replied: s.replied || {}, // { 帖子id: { kw, at, content } } —— 自己回过的，方便回读楼中楼
      round: s.round || null,   // { id, startedAt, replies, images } —— 当前这一轮的计数
      imagesToday: s.imagesToday || { date: '', count: 0, byId: {} },
      newThreads: s.newThreads || { date: '', count: 0 },
    }
  } catch {
    return { date: today(), replies: 0, subReplies: 0, mentionReplies: 0, mentionReplied: {}, subReplied: {}, floorFollowUps: {}, lastReplyAt: 0, barLastReplyAt: {}, barOrderCursor: 0, signed: {}, seen: {}, replied: {}, round: null, imagesToday: { date: '', count: 0, byId: {} }, newThreads: { date: '', count: 0 } }
  }
}

export function writeState(s) {
  fs.mkdirSync(homeDir(), { recursive: true })
  fs.writeFileSync(stateFile(), JSON.stringify(s, null, 1))
}

/** 每天零点（按日期字符串）自动把当日计数清零 */
export function freshState() {
  const s = readState()
  if (!Object.keys(s.barLastReplyAt).length) {
    for (const row of replyAuditRows()) s.barLastReplyAt[row.kw] = Math.max(Number(s.barLastReplyAt[row.kw] || 0), row.at)
  }
  if (s.date !== today()) {
    s.date = today()
    s.replies = 0
    s.subReplies = 0
    s.mentionReplies = 0
    s.lastReplyAt = 0
    s.round = null
    s.imagesToday = { date: today(), count: 0, byId: {} }
    s.newThreads = { date: today(), count: 0 }
    try { writeState(s) } catch { /* 盘写不了也不能影响读 */ }
  }
  return s
}

export function audit(entry) {
  try {
    fs.mkdirSync(homeDir(), { recursive: true })
    const f = auditFile()
    fs.appendFileSync(f, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
    try { fs.chmodSync(f, 0o640) } catch { /* ignore */ }
  } catch { /* 审计写不进去不能影响主流程 */ }
}

export function pruneSeen(seen, days = 14) {
  const cut = Date.now() - days * 86400_000
  for (const [k, v] of Object.entries(seen)) if (Number(v) < cut) delete seen[k]
  return seen
}
