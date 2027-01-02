/**
 * lib/config.mjs —— 插件自己的配置（不依赖宿主的 schemastery 表单）
 *
 * 为什么自己存一份：DSH 的自动表单在部分版本/客户端上不渲染，
 * 结果就是「设置页里只有一个 BDUSS 框，吧列表和开关根本没地方改」。
 * 所以：配置文件 + 自己的 HTTP 接口 + 设置页里的控件，三件套自给自足。
 *
 * 位置：$DSH_HOME/tieba-duty/config.json（600）。宿主传进来的 config 只当默认值。
 */
import fs from 'node:fs'
import path from 'node:path'
import { homeDir } from './tieba.js'

export const configFile = () => path.join(homeDir(), 'config.json')

export const DEFAULTS = {
  // 默认不刷任何吧：必须用户自己填（贴吧名称差异大，猜错就白跑）
  bars: [],
  keywords: [],
  autoSign: false,
  autoFollow: true,   // 新加的吧没关注 → 自动关注（否则签到会被「未加入此吧」挡住）
  signAllFollowed: false,  // 签到时是否连「账号关注的所有吧」一起签
  evolvePersona: false,       // 学习总开关：从吧里提炼语气样本
  learnHotOnly: true,         // 只从高赞楼层学
  allowSoak: false,           // 旧「泡满 3 次改人设」：默认关，需显式打开
  allowSubReply: false,       // 回复自己楼中楼：默认关
  allowChatRun: false,        // 允许模型在聊天/QQ 里触发一轮：默认关
  allowMentionReply: false,   // 被 @ 时回复：默认关
  ownerOnlyMention: false,    // 仅响应主人 @（开启时忽略普通吧友的 @）
  mentionMaxAgeMin: 720,      // 只回最近 N 分钟内的 @ / 评论
  mentionPerDay: 3,           // 兼容旧配置字段（现优先使用每帖每楼独立追问额度）
  subReplyPerRound: 1,        // 每轮最多回几条楼中楼（0=不限）
  subReplyPerDay: 3,          // 兼容旧配置字段
  followUpPerFloor: 3,        // 每帖每楼独立评论/@ 回复额度（不占当天主楼配额，0=不限）
  allowNewThread: false,      // 允许 AI 自己发新帖（默认关）
  newThreadPerDay: 1,         // 每天最多发几个帖
  allowImages: false,         // 允许 AI 发图（默认关）
  imagePostExperimental: false, // 实验：用 /mo/q/apubpost + upload_img_info 真发图（未验证）
  imagePerDay: 10,            // 每天最多发几张图
  autoReply: false,
  ownerIds: ['owner_username', 'owner_nickname', '100000001'], // 主人贴吧账号白名单（用户名/昵称/ID/portrait前缀，可网页自定义）
  replyProvider: 'gemini',   // 回帖模型所属渠道/提供商（默认走 gemini-4-hydrogen-high-ais，不再默认 GPT）
  replyModel: 'gemini-4-hydrogen-high-ais', // 回帖使用的模型，前端实时根据 DSH 渠道下拉选择
  replyReasoningEffort: '', // 空值使用模型默认思考强度
  threadSessions: false,     // 默认关闭每帖独立会话：所有追问/@共用1个固定互动专席，避免会话碎片化、更容易累计触发压缩归档
  answerQuestions: true,   // 允许回帖里解答别人的疑问
  toneGate: true,          // 拦「客服腔」（只拦几个词，不管长短）
  dedupeDays: 7,           // 读过的帖，多少天内不再推
  breakerEnabled: true,    // 风险熔断开关：遇到百度安全验证时是否暂停
  breakerMin: 30,          // 熔断时长（分钟）
  requestGapMs: 1200,      // 两次请求的间隔（越小越快，越容易被风控）
  mention: '',             // 回帖时 @ 谁（贴吧昵称，留空不 @）
  mentionEvery: false,     // 每条回复都带上？默认关，只在需要时手动传
  autoRun: false,          // 每天自动跑一轮（headless 子进程）—— 默认关
  valleyOnly: true,        // 只在谷时跑（工作日 9-12 / 14-18 之外）
  peakValley: false,       // 峰谷自动刷（总开关，照刷B站的口径）
  noon: true,              // 峰谷子开关：午间谷 12-14
  night: true,             // 峰谷子开关：晚间谷 18-次日9
  intervalEnabled: false,  // 24h 定时循环自动刷（按分钟间隔全天候触发）
  intervalMin: 60,         // 巡逻间隔（分钟，默认 60 = 每 1 小时刷一次；可调 15~1440）
  runHour: 21,             // 几点后跑
  headlessProfile: 'headless',
  dshBin: '',              // 空 = 走 PATH 里的 dsh
  readPerRound: 5,   // 一轮最多读几个楼
  maxThreadAgeDays: 14, // 只回复最近 N 天内发帖，0=不限
  replyPerRound: 1,  // 一轮最多回几条
  replyPerDay: 5,   // 新装默认全天 5 条（想多回自己调）
  replyGapSec: 30,
  signHour: 9,
  // 人设：写在这里，或者指一个外部文件
  personaText: '',
  personaFile: '',
  styleSamples: '',        // 3~5 句「她平时怎么说话」的样本，回帖时照着学
  // 日记：总闸 + 私人日记单独一把锁
  diaryEnabled: true,
  diaryPrivate: true,
}

const clampInt = (v, lo, hi, dflt) => {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.max(lo, Math.min(hi, Math.round(n)))
}

export function normalize(raw = {}) {
  const bars = Array.isArray(raw.bars)
    ? raw.bars.map((s) => String(s).trim()).filter(Boolean)
    : String(raw.bars || '').split(/[\n,，]/).map((s) => s.trim()).filter(Boolean)
  const owners = Array.isArray(raw.ownerIds)
    ? raw.ownerIds.map((s) => String(s).trim()).filter(Boolean)
    : String(raw.ownerIds != null ? raw.ownerIds : DEFAULTS.ownerIds.join(',')).split(/[\n,，]/).map((s) => s.trim()).filter(Boolean)
  return {
    bars: bars.slice(0, 20),
    ownerIds: owners.slice(0, 20),
    keywords: Array.isArray(raw.keywords) ? raw.keywords.map(String).filter(Boolean).slice(0, 50) : [],
    autoSign: raw.autoSign === true,
    autoFollow: raw.autoFollow !== false,
    signAllFollowed: raw.signAllFollowed === true,
    personaText: String(raw.personaText || '').slice(0, 20000),
    personaFile: String(raw.personaFile || '').slice(0, 500),
    styleSamples: String(raw.styleSamples || '').slice(0, 4000),
    diaryEnabled: raw.diaryEnabled !== false,
    diaryPrivate: raw.diaryPrivate !== false,
    evolvePersona: raw.evolvePersona === true,
    learnHotOnly: raw.learnHotOnly !== false,
    allowSoak: raw.allowSoak === true,
    allowSubReply: raw.allowSubReply === true,
    allowChatRun: raw.allowChatRun === true,
    allowMentionReply: raw.allowMentionReply === true,
    ownerOnlyMention: raw.ownerOnlyMention === true,
    mentionMaxAgeMin: clampInt(raw.mentionMaxAgeMin, 10, 10080, 720),
    mentionPerDay: clampInt(raw.mentionPerDay, 1, 100, 3),
    subReplyPerRound: clampInt(raw.subReplyPerRound, 0, 50, 1),
    subReplyPerDay: clampInt(raw.subReplyPerDay, 1, 100, 3),
    followUpPerFloor: clampInt(raw.followUpPerFloor, 0, 50, DEFAULTS.followUpPerFloor),
    allowNewThread: raw.allowNewThread === true,
    newThreadPerDay: clampInt(raw.newThreadPerDay, 0, 10, DEFAULTS.newThreadPerDay),
    allowImages: raw.allowImages === true,
    imagePostExperimental: raw.imagePostExperimental === true,
    imagePerDay: clampInt(raw.imagePerDay, 0, 50, DEFAULTS.imagePerDay),
    autoReply: raw.autoReply === true,
    replyProvider: String(raw.replyProvider || DEFAULTS.replyProvider).trim() || DEFAULTS.replyProvider,
    replyModel: String(raw.replyModel || DEFAULTS.replyModel).trim() || DEFAULTS.replyModel,
    replyReasoningEffort: typeof raw.replyReasoningEffort === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(raw.replyReasoningEffort) ? raw.replyReasoningEffort : '',
    threadSessions: raw.threadSessions === true,
    answerQuestions: raw.answerQuestions !== false,
    toneGate: raw.toneGate !== false,
    dedupeDays: clampInt(raw.dedupeDays, 1, 60, DEFAULTS.dedupeDays),
    breakerEnabled: raw.breakerEnabled !== false,
    breakerMin: clampInt(raw.breakerMin, 1, 720, DEFAULTS.breakerMin),
    requestGapMs: clampInt(raw.requestGapMs, 300, 5000, DEFAULTS.requestGapMs),
    mention: String(raw.mention || '').slice(0, 40),
    mentionEvery: raw.mentionEvery === true,
    autoRun: raw.autoRun === true,
    valleyOnly: raw.valleyOnly !== false,
    runHour: clampInt(raw.runHour, 0, 23, DEFAULTS.runHour),
    peakValley: raw.peakValley === true,
    noon: raw.noon !== false,
    night: raw.night !== false,
    intervalEnabled: raw.intervalEnabled === true,
    intervalMin: clampInt(raw.intervalMin, 15, 1440, DEFAULTS.intervalMin),
    headlessProfile: String(raw.headlessProfile || DEFAULTS.headlessProfile).slice(0, 40),
    dshBin: String(raw.dshBin || '').slice(0, 300),
    readPerRound: clampInt(raw.readPerRound, 1, 20, DEFAULTS.readPerRound),
    maxThreadAgeDays: clampInt(raw.maxThreadAgeDays, 0, 3650, DEFAULTS.maxThreadAgeDays),
    replyPerRound: clampInt(raw.replyPerRound, 0, 10, DEFAULTS.replyPerRound),
    replyPerDay: clampInt(raw.replyPerDay, 0, 30, DEFAULTS.replyPerDay),
    replyGapSec: clampInt(raw.replyGapSec, 10, 3600, DEFAULTS.replyGapSec),
    signHour: clampInt(raw.signHour, 0, 23, DEFAULTS.signHour),
  }
}

export function readConfig(override = {}) {
  let saved = {}
  try { saved = JSON.parse(fs.readFileSync(configFile(), 'utf8')) } catch { /* 还没有配置文件 */ }
  // 优先级：磁盘里的 > 宿主传进来的 > 内置默认
  return normalize({ ...DEFAULTS, ...override, ...saved })
}

export function writeConfig(patch = {}) {
  const next = normalize({ ...readConfig(), ...patch })
  fs.mkdirSync(homeDir(), { recursive: true })
  fs.writeFileSync(configFile(), JSON.stringify(next, null, 1) + '\n', { mode: 0o600 })
  fs.chmodSync(configFile(), 0o600)
  return next
}
