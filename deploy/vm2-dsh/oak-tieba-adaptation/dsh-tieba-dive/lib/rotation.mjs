/** Pure scheduling and public refusal classification helpers. */
export function orderBarsForPatrol(bars, barLastReplyAt = {}, cursor = 0) {
  const unique = [...new Set((Array.isArray(bars) ? bars : []).map(kw => String(kw ?? '').trim()).filter(Boolean))]
  if (!unique.length) return []
  const start = ((Math.trunc(Number(cursor) || 0) % unique.length) + unique.length) % unique.length
  const rotated = [...unique.slice(start), ...unique.slice(0, start)]
  return rotated.sort((a, b) => Number(barLastReplyAt[a] || 0) - Number(barLastReplyAt[b] || 0))
}

export function computeCooldown(cfg, lastReplyAt, now = Date.now()) {
  lastReplyAt = Number(lastReplyAt) || 0
  const nextReplyAt = lastReplyAt ? lastReplyAt + Number(cfg.replyGapSec || 0) * 1000 : 0
  return { lastReplyAt, nextReplyAt, gapRemainingSec: Math.max(0, Math.ceil((nextReplyAt - now) / 1000)) }
}

export function classifyToolDenyCode(message) {
  const text = String(message || '')
  const explicit = text.match(/\b(RATE_COOLDOWN|QUOTA_EXHAUSTED|UNAUTHORIZED|THREAD_LIMIT|DUPLICATE_THREAD|STYLE_REJECTED|SECURITY_BLOCKED)\b/)
  if (explicit) return explicit[1]
  if (/冷却|太快|再等|频率|cooldown/i.test(text)) return 'RATE_COOLDOWN'
  if (/同帖.*(?:上限|已回复)|此楼.*已回复|本楼追问额度|每帖|每楼/.test(text)) return 'THREAD_LIMIT'
  if (/已经回过|已回过|重复回复/.test(text)) return 'DUPLICATE_THREAD'
  if (/额度.*(?:用完|已满)|每日.*上限|每天.*上限|每日主楼总回复/.test(text)) return 'QUOTA_EXHAUSTED'
  if (/没确认|未授权|尚未授权|confirm|BDUSS|关着|未开启|关掉|白名单|不在 bars/.test(text)) return 'UNAUTHORIZED'
  if (/不该发|泄露|内网|凭据|密钥|令牌|外链|系统、文件|门禁.*(?:损坏|不可用)|状态.*(?:损坏|无效)|安全验证/.test(text)) return 'SECURITY_BLOCKED'
  if (/正文|纯文本|Markdown|HTML|符号|标点|出处|证据编号|客服|套话|第一段|开头|八股|字句|分段|换行|超过.*字/.test(text)) return 'STYLE_REJECTED'
  return 'DENIED'
}
