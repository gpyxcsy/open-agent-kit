// Durable, fail-closed policy shared by web and headless instances.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const OUTBOUND = new Set(['tieba_sign', 'tieba_follow', 'tieba_reply', 'tieba_reply_sub',
  'tieba_reply_mention', 'tieba_new_thread', 'tieba_post_thread']);
const REPLIES = new Set(['tieba_reply', 'tieba_reply_sub', 'tieba_reply_mention']);
const THREADS = new Set(['tieba_new_thread', 'tieba_post_thread']);
const FOLLOW_UPS = new Set(['tieba_reply_sub', 'tieba_reply_mention']);
const MEMORY = new Set(['ping', 'smart_rag_query', 'memory_recall', 'memory_remember', 'distill_and_promote']
  .map(name => 'mcp__oak_philosophy__' + name));
const MEMORY_WRITES = new Set(['memory_remember', 'distill_and_promote'].map(name => 'mcp__oak_philosophy__' + name));
export const chinaDate = (now = Date.now()) => new Date(now + 8 * 3600000).toISOString().slice(0, 10);

// Hard gate: forbid writing posting errors, error codes, or self-inferred length caps/limits into tieba_forum memory.
const MEMORY_FORBIDDEN_ERROR_CODE = /\b(?:238009|230273|STYLE_REJECTED|RATE_COOLDOWN|THREAD_RESTRICTED|SESSION_LOCKED|QUOTA_EXHAUSTED)\b|\bno\s*[:=：]\s*8009\b/iu;
const MEMORY_FORBIDDEN_LIMIT_CLAIM = /(?:(?:限制|上限|门禁|压[缩至到]|控制[在到]|超过|不得超过|不超过|不能超过|长度[在为是]?|正文(?:长度)?[在为是]?)\s*[^\n。；;]{0,16}\d{2,4}\s*字|\d{2,4}\s*字\s*(?:以内|内限制|硬?上限|限制|门禁|截断)|(?:reply|回复|接口)\s*[^\n。；;]{0,20}(?:限制|上限)[^\n。；;]{0,16}\d{2,4}\s*字)/iu;
const MEMORY_FORBIDDEN_LESSON = /(?:教训记录|观察[：:])[^\n]{0,120}(?:限制|上限|error|错误码|拒绝|风控|拦截|压缩|门禁)/iu;

export function memoryWriteDenial(content) {
  if (typeof content !== 'string' || !content.trim()) return '记忆内容必须是非空文本。';
  const normalized = content.normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/gu, '');
  if (MEMORY_FORBIDDEN_ERROR_CODE.test(normalized)) {
    return '禁止将发帖错误码或拦截状态（如 238009、230273、DENIED/RATE_COOLDOWN/STYLE_REJECTED 等）作为教训写入 tieba_forum 长期记忆。';
  }
  if (MEMORY_FORBIDDEN_LIMIT_CLAIM.test(normalized)) {
    return '禁止将推测的字数上限、长度门禁或接口限制写入 tieba_forum 长期记忆；字数与接口规则一律以实时工具返回为准。';
  }
  if (MEMORY_FORBIDDEN_LESSON.test(normalized)) {
    return '禁止将发帖报错归因成“教训记录/接口观察”写入 tieba_forum 长期记忆；仅沉淀有价值的哲学讨论结论或吧友论点。';
  }
  return undefined;
}
// Compact guard list targeting genuine boilerplate/disclaimer tails without over-blocking normal Chinese reasoning.
export const DEFENSIVE_PHRASES = Object.freeze([
  '但这并不代表', '这并不意味着', '不必然意味着', '不能一概而论',
  '不能全盘肯定', '不能全盘否定', '以偏概全', '需要强调的是', '需要指出的是',
  '评论材料', '以上相关分析为转述', '非经典作家原话', '并非经典作家原话', '不代表经典作家观点', '仅供参考',
  '综上所述', '总而言之', '总的来说', '简而言之', '值得注意的是',
  '作为AI', '作为助手', '希望对你有帮助', '如有疑问',
]);

export function classifyDenialCode(reason) {
  const text = String(reason || '');
  const explicit = text.match(/\b(STYLE_REJECTED|RATE_COOLDOWN|QUOTA_EXHAUSTED|UNAUTHORIZED|THREAD_LIMIT|DUPLICATE_THREAD|SECURITY_BLOCKED)\b/);
  if (explicit) return explicit[1];
  if (/冷却|太快|再等|cooldown/i.test(text)) return 'RATE_COOLDOWN';
  if (/同帖.*(?:上限|已回复)|此楼.*已回复|本楼追问额度/.test(text)) return 'THREAD_LIMIT';
  if (/已经回过|已回过|重复回复/.test(text)) return 'DUPLICATE_THREAD';
  if (/每日主楼总回复|额度.*(?:用完|已满)|每日.*上限/.test(text)) return 'QUOTA_EXHAUSTED';
  if (/尚未授权|未授权|confirm|白名单|未开启|关着/.test(text)) return 'UNAUTHORIZED';
  if (/泄露|密钥|密码|令牌|凭据|内网|外链|系统、文件|门禁|状态.*(?:损坏|无效)|真实.*tid|无法确认/.test(text)) return 'SECURITY_BLOCKED';
  if (/正文|纯文本|Markdown|HTML|超过.*字|防御性|客服|第一段|开头|八股|字句|出处|证据编号|分段|换行|公开回复禁止|先报书名|书名号/.test(text)) return 'STYLE_REJECTED';
  return 'DENIED';
}

// Strip only validated single title marks for punctuation checking; never alter sent text.
function titlePunctuationDraft(body) {
  return body.split('\n').map(line => {
    const tail = /^E[1-9]\d*\s*——\s*/.test(line);
    let doubleDepth = 0, singleDepth = 0, valid = true, output = '';
    for (const char of line) {
      if (char === '《') { if (singleDepth) valid = false; doubleDepth++; }
      if (char === '》') { if (singleDepth || !doubleDepth) valid = false; doubleDepth--; }
      if (char === '〈') {
        if (singleDepth || (!doubleDepth && (!tail || /[《》]/u.test(line)))) valid = false;
        singleDepth++;
      } else if (char === '〉') {
        if (singleDepth !== 1) valid = false;
        singleDepth--;
      } else output += char;
    }
    return valid && singleDepth === 0 && doubleDepth === 0 ? output : line;
  }).join('\n');
}

export function denial(name, input, allowSend = process.env.OAK_TIEBA_ALLOW_SEND === '1') {
  if (typeof name !== 'string' || (!name.startsWith('tieba_') && !MEMORY.has(name)))
    return '本实例仅允许贴吧工具与五个 OAK 哲学/贴吧记忆工具，禁止系统、文件和网页工具。';
  if (OUTBOUND.has(name) && !allowSend)
    return '尚未授权公开发送：OAK_TIEBA_ALLOW_SEND 必须等于 1，签到、关注及发帖均被硬门禁拒绝。';
}

function readGuardPolicy(policyFile) {
  let fileCfg = {};
  if (policyFile) {
    try {
      const parsed = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) fileCfg = parsed;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('门禁策略文件损坏，拒绝发送。');
    }
  }
  return fileCfg;
}

function contentDenial(name, input, cfg, { strictPunctuation = true, isOwner = false, allowedTitles = [] } = {}) {
  if (typeof input.content !== 'string' || !input.content.trim()) return '回复正文必须是非空纯文本。';
  let body = input.content.trim();
  if (input.imageId) return '仅允许纯文本，禁止带图回复。';
  const limit = name === 'tieba_reply' ? 1800 : (THREADS.has(name) ? 2000 : (isOwner ? 500 : 300));
  if ([...body].length > limit) return `回复超过 ${limit} 字硬上限（含追加的 @ 昵称）。`;
  if (/\*\*|(?:^|\n)\s*(?:#{1,6}\s|>\s|[-*+]\s|\d+\.\s)|\[[^\]]*\]\([^)]*\)|```|~~~|`|<\/?[a-z][^>]*>/im.test(body))
    return '仅允许纯文本，禁止 Markdown、代码块或 HTML。';
  if (/https?:\/\/|www\./i.test(body)) return '禁止公开回复包含外链。';
  const tone = body.normalize('NFKC').replace(/[\s\u200b-\u200f\u202a-\u202e\u2060\ufeff]/gu, '').toLowerCase();
  const phrase = DEFENSIVE_PHRASES.find(item => tone.includes(item.toLowerCase()))
    || (/(?:主帖|原帖|楼主|帖子)(?:并未|未|没有|没)(?:给出|提供|交代)[^。！？]{0,45}(?:证据|依据|材料)/u.test(tone) ? '以原帖未提供证据作空转收尾' : '');
  if (phrase || /首先[\s\S]*其次/.test(tone))
    return `回复含防御性套话或客服腔“${phrase || '首先…其次…'}”，请直接写具体判断、依据和成立条件后重试。`;
  // Reject classic AI "不是……而是……" / "不是……却是……" / "既不……更不……" formulaic antithesis templates
  const notButMatches = body.match(/(?:并|可|而)?不是[^。！？\n]{1,50}(?:，|,)?\s*(?:而是|却是)|既不[^。！？\n]{1,35}(?:也|更)不/gu) || [];
  if (notButMatches.length >= 1) {
    return '回复使用了“不是……而是……”或“既不……更不……”这类先否定再转折的 AI 八股对比句式，请改用平实的正面陈述或生活切入重写。';
  }
  if (/\b(?:10(?:\.\d{1,3}){3}|127(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2}|11(?:\.\d{1,3}){3}|0\.0\.0\.0)\b|localhost|(?:fc|fd)[0-9a-f]{2}:|fe80:|::1\b/i.test(body))
    return '禁止泄露内网 IP 或内部地址。';
  if (/\b(?:sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9]{12,}|AKIA[A-Z0-9]{16})|BEGIN [A-Z ]*PRIVATE KEY|(?:api[_ -]?key|access[_ -]?token|password|passwd|secret|BDUSS|STOKEN|密钥|密码)\s*[:=：]\s*\S+/i.test(body))
    return '禁止泄露密钥、密码、令牌或贴吧凭据。';
  const bodyWithoutTail = body.replace(/^E[1-9]\d*\s*——\s*[^\n]*$/gm, '');
  // Check verdicts, recaps, empathy pivots and framework announcements only in the opening paragraph.
  const firstPara = bodyWithoutTail.trim().split(/\n\s*\n/)[0].trim();
  const firstSentence = firstPara.split(/[。！？]/)[0].trim();
  const allowed = new Set((Array.isArray(allowedTitles) ? allowedTitles : []).map(String).map(s => s.trim()).filter(Boolean));
  const bookOpening = /^(?:(?:马克思|恩格斯|列宁|斯大林|毛泽东|黑格尔|康德|卢卡奇|阿尔都塞|葛兰西)(?:和[^，。]{1,8})?(?:在|于)《([^》]+)》|《([^》]+)》(?:里|中|上)?(?:明确|严格|早已|早将|早就|曾经|就|早|指出|说过|解释|区分|界定|写|强调|说明|规定|揭示|告诉|论述|讲|批判|提出)|(?:在|于|据|按)《([^》]+)》(?:第一|第[一二三四五六七八九十\d]+[卷章节篇]|里|中|上)(?:里|中|上)?(?:明确|严格|早已|早将|早就|就|规定|界定|区分|解释|指出|说过|论述|写|讲|说明|提到|批判|提出|把|将))/u;
  const bookMatch = firstSentence.match(bookOpening);
  const bookTitle = bookMatch && (bookMatch[1] || bookMatch[2] || bookMatch[3]);
  if ((name === 'tieba_reply' || FOLLOW_UPS.has(name)) && bookMatch && !allowed.has(bookTitle) && !bookTitle.includes('〈'))
    return '不要在开头或正文前部先报书名（如“某某在《……》里明确规定/指出/区分”），除非主帖刻意提到了那本书。请删掉开头的作者和书名号，直接从具体道理、事实或标准讲起，把依据放到句末 [E1] 和末尾 E1 —— 出处行。';
  const openingConclusion = /^(?:批驳|戳破|抨击)[^。！？\n]{0,40}(?:方向很准|很扎实|切入点)|^你这(?:几条|三点|篇|种说法|观点)[^。！？\n]{0,35}(?:踩在|滑出|混为一谈|搞反|错|正好)|^(?:把|将)[^。！？\n]{1,55}(?:理解成|等同于|混为一谈|混成一团|看成|说成|当作|当成|归咎于|推给|归因于|定性为|概括为|描述成|塑造成|简化成|简化为|解释成|解释为|折算成|换算成|拆成|拆分为|归结为|归入|算作|视作|视为)[^。！？\n]{0,60}|^(?:(?:讨论|谈论|分析|评价|看待|判断|衡量)[^。！？\n]{1,45}(?:是不是|到底|算不算|能否|需要先|得先|首先要|关键在于)|[^。！？\n]{1,30}(?:到底|究竟)(?:算不算|是不是|能不能|怎么看)[^。！？\n]{0,30}(?:得先看|需要先看|先看|关键在于|首先))|^所谓[^。！？\n]{1,40}(?:其实|本质上|实质上|就是|混淆了|偷换了)|^你遇到的[^。！？\n]{0,40}(?:其实|正好)|^拿[^。！？\n]{0,40}(?:确实戳中|这其实)|^你(?:的理解|这个说法|这句|的直觉)[^。！？\n]{0,20}(?:是对的|准确|正确|没错|非常准|很准)|^(?:网络上|网上|现实中)?(?:常|经常)?有人(?:把|将)[^。！？\n]{0,50}(?:当成|当作|说成|看成)|^(?:帖子底下|帖子里|楼里|主帖里?)有人(?:聊起|提到|说|问)|^看到你(?:专门|去|把)[^。！？\n]{0,40}(?:查了|翻了|核对)/u.test(firstSentence)
    || /其实(?:正好|恰恰|确实|往往|正|早)?(?:对应|就是|是|说明|反映|戳中|混淆|非常|很)|实质上是|往往是因为|说白了就是|本质上就是|本身就是|其实是|看反了|搞反了|踩偏了|说偏了|站不住脚|不成立|荒谬的|错了|很扎实|很准|非常准|说得对|有道理|切中|一针见血|给改写掉了|是先把|同样漏掉了|拆成互不相干|滑进了|翻版/u.test(firstSentence)
    || /(?:主帖|楼主|这(?:个|种)(?:画面|问题|感觉|现象|情况|说法)|这件事|这句|这里头|这里面)[^。！？\n]{0,35}(?:正好触及|恰恰说明|背后其实|其实夹着|正好说明|揭示了|反映出|指向了|矛盾|冲突|根源|已经悄悄|套进了|摆出的(?:整条|全部)?(?:思考)?线索)/u.test(firstPara)
    || /很容易给人一种[^。！？\n]{1,25}的感觉|能看得出是在[^。！？\n]{1,25}(?:认真|琢磨|思考)|(?:很多人|不少人)(?:会)?下意识以为|这就是主帖(?:摆出的|讲的|说的)|(?:^|[；;]\s*)反过来(?:认为|觉得|说)[^。！？\n]{0,55}(?:同样|也)(?:漏掉了|错了|偏了|站不住)/u.test(firstPara)
    || /^(?:这(?:个|几个|些)?问题)?放进[^。！？\n]{1,35}(?:里|中)?(?:来)?看|^先(?:回答|说说|说清楚|理清|拆开|看)[^。！？\n]{0,25}(?:问题|细节|几点|概念|这里|这边|楼)|^从(?:[^。！？\n]{0,20}(?:视角|角度|框架)|(?:政治经济学|马克思主义|唯物史观|辩证法))(?:上|里|中)?(?:来看|看|来说)?[，,]|^[^。！？\n]{0,35}(?:需要|得|必须|应该)先(?:把|将)[^。！？\n]{1,35}(?:拆开|理清|分清|说清楚|摆开)/u.test(firstSentence)
    || /(?:从|按)[^。！？\n]{1,25}(?:视角|角度|框架|方法)(?:来看|剖析|分析)[^。！？\n]{0,25}(?:有几处|需要拆开|边界会清楚|关键不能)|有几(?:处|个)(?:概念|问题|因果|层意思)(?:和(?:概念|问题|因果)(?:关系)?)?需要(?:拆开|分清|理清|单独看)|关键(?:是|在于)?不能(?:把|将)[^。！？\n]{1,35}混(?:成一团|为一谈)/u.test(firstPara)
    || /^你(?:担心|问|说|提到|列|总结|纠结)的[^。！？\n]{1,45}(?:，|,)?\s*(?:其实|正好|恰恰|确实|本身|说明|对应)/u.test(firstPara)
    || /(?:确实让人|听着确实|读下来确实)[^。！？\n]{0,20}(?:喘不过气|窒息|难受|焦虑|压抑|心累|扎心|共鸣)[，,。\s]*(?:(?:文章里的)?(?:切身)?(?:痛感|情绪|感受|处境)很真实|真要按|但真要)|(?:痛感|感受|焦虑|情绪|处境)很真实[^。！？\n]{0,15}(?:[。，]|$)/u.test(firstPara);
  if ((name === 'tieba_reply' || FOLLOW_UPS.has(name)) && openingConclusion) {
    return '第一段违反开头不先摆结论、复述问题、共情点评或报幕搭框架的要求。删掉第一段的概述、共情或报幕铺垫，第一句直接上具体事实、历史材料、机制或核心分歧，不要用“把……说成/归咎于/推给……”、“将……”、“讨论……需要先拆开”、“从政治经济学上看”、“所谓……”起手。';
  }
  // Reject "把" overuse (e.g. >=4 occurrences of "把" in main reply or >=3 in short sub-reply)
  const baCount = (bodyWithoutTail.match(/把/gu) || []).length;
  const maxBa = name === 'tieba_reply' ? 3 : 2;
  if ((name === 'tieba_reply' || FOLLOW_UPS.has(name)) && baCount > maxBa) {
    return `正文里“把”字句过多（出现了 ${baCount} 次“把”），容易显得说教绕口。请把多余的“把 A 当成/拆成/说成 B”改写成直接的主谓陈述句（全篇最多保留 ${maxBa} 个“把”字）。`;
  }
  // Pair inline evidence with bibliography.
  if (name === 'tieba_reply') {
    const sourceTags = [...body.matchAll(/^E([1-9]\d*)\s*——\s*([^\n]+)$/gm)];
    const inlineTags = [...bodyWithoutTail.matchAll(/\[E([1-9]\d*)\]/g)].map(m => m[1]);
    const tailIds = sourceTags.map(m => m[1]);
    if (new Set(tailIds).size !== tailIds.length) return '末尾出处编号存在重复，请合并或重新编号后重试。';
    if (inlineTags.some(tag => !sourceTags.some(m => m[1] === tag))) return '正文证据编号缺少对应的详细出处，请补齐对应的出处段落。';
    if (sourceTags.some(m => !inlineTags.includes(m[1]))) return '末尾出处没有对应正文证据编号。';
    if (sourceTags.some(m => !/(?:《[^》]+》|〈[^〈〉]+〉)/u.test(m[2]) || !m[2].replace(/《[^》]+》|〈[^〈〉]+〉/gu, '').replace(/[，。、·\-－–（）()\s]/g, ''))) return '出处过于简略，请写明真实作者和完整书名，章节卷次版本页码有则补齐，不得编造。';
  }
  // Reject long single-block walls of text on main replies (>220 chars without any newline)
  if (name === 'tieba_reply' && [...body].length > 220 && !body.includes('\n')) {
    return '主楼回复字数较多时请多换行分段（每讲完一个小意思就换行/空行），不要一整大段糊在一起。';
  }
  // Mandatory output contract, independent of the legacy strictPunctuation switch.
  // Only draft content is checked. Recipient protocol is added later by the Tieba transport.
  // Allow page-range hyphens (－/-/–) inside `E1 —— ...` citation tail lines only.
  const punctuationDraft = titlePunctuationDraft(body)
    .replace(/^E[1-9]\d*\s*——\s*([^\r\n]+)$/gm, (_line, src) => src.replace(/[-－–]/g, ''))
    .replace(/\[E[1-9]\d*\]/g, '');
  if (/[^\p{L}\p{N} ，。、·~～《》（）()\r\n]/u.test(punctuationDraft)) {
    return '公开回复禁止冒号、分号、各类引号及其他杂乱符号；正文使用中文逗号、句号和自然分段，允许顿号、译名间隔号、波浪号、书名号、出处注释括号及规范 [E1]/E1 —— 出处格式。';
  }

}

export function resultValue(result) {
  if (!result || result.isError) return undefined;
  let value = result.value;
  // Upstream compatibility toolkit returns a JSON wrapper with text blocks.
  for (let depth = 0; depth < 3; depth++) {
    if (value && typeof value === 'object' && typeof value.ok === 'boolean') return value;
    const blocks = value?.content || (depth === 0 ? result.content : undefined);
    const text = blocks?.find(block => block.type === 'text')?.text;
    if (!text) return value;
    try { value = JSON.parse(text); } catch { return undefined; }
  }
  return value;
}

export function createGuard({ home = process.env.DSH_HOME, now = () => Date.now(),
  policyFile = process.env.OAK_TIEBA_GUARD_POLICY_FILE || '/var/lib/oak-tieba-shared/guard-policy.json',
  allowSend = () => process.env.OAK_TIEBA_ALLOW_SEND === '1' || readGuardPolicy(policyFile).allowSend === true } = {}) {
  const dir = path.join(home || path.join(process.env.HOME || '.', '.dsh'), 'tieba-duty');
  const stateFile = path.join(dir, 'oak-guard-state.json');
  const lock = stateFile + '.lock';
  const admitted = new Map();
  const mentions = new Map();
  const ownerThreads = new Map();
  const threadTitles = new Map();
  function resolveLimits(cfg) {
    const gp = readGuardPolicy(policyFile);
    const rawDaily = gp.dailyReplyLimit !== undefined ? Number(gp.dailyReplyLimit) : Number(cfg.replyPerDay ?? 10);
    const dailyLimit = Number.isFinite(rawDaily) ? Math.max(0, Math.min(100, Math.floor(rawDaily))) : 0;
    const rawThread = gp.threadReplyLimit !== undefined ? Number(gp.threadReplyLimit)
      : (cfg.oakThreadReplyLimit !== undefined ? Number(cfg.oakThreadReplyLimit) : 3);
    const threadLimit = Number.isFinite(rawThread) ? Math.max(0, Math.min(50, Math.floor(rawThread))) : 3;
    const rawFollowUp = gp.followUpPerFloorLimit !== undefined ? Number(gp.followUpPerFloorLimit)
      : (cfg.followUpPerFloor !== undefined ? Number(cfg.followUpPerFloor) : 3);
    const followUpLimit = Number.isFinite(rawFollowUp) ? Math.max(0, Math.min(50, Math.floor(rawFollowUp))) : 3;
    const strictPunctuation = gp.strictPunctuation !== undefined ? gp.strictPunctuation === true : true;
    return { dailyLimit, threadLimit, followUpLimit, strictPunctuation };
  }
  function transaction(fn) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let fd;
    try { fd = fs.openSync(lock, 'wx', 0o600); }
    catch { throw new Error('门禁状态正被另一进程锁定或锁未清理；为防超额，本次拒绝发送。'); }
    try {
      let state;
      try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw new Error('门禁状态损坏，拒绝发送。'); }
      state ||= { version: 1, date: chinaDate(now()), daily: 0, threads: {}, floors: {}, pending: {} };
      if (!state.floors) state.floors = {};
      if (state.version !== 1 || !/^\d{4}-\d{2}-\d{2}$/.test(state.date) ||
          !Number.isSafeInteger(state.daily) || state.daily < 0 ||
          !state.threads || typeof state.threads !== 'object' || Array.isArray(state.threads) ||
          !state.floors || typeof state.floors !== 'object' || Array.isArray(state.floors) ||
          !state.pending || typeof state.pending !== 'object' || Array.isArray(state.pending) ||
          Object.entries(state.threads).some(([tid, count]) => !/^\d+$/.test(tid) || !Number.isSafeInteger(count) || count < 0) ||
          Object.entries(state.floors).some(([fk, count]) => !/^\d+:[a-zA-Z0-9_-]+$/.test(fk) || !Number.isSafeInteger(count) || count < 0) ||
          Object.values(state.pending).some(p => !p || !/^\d+$/.test(p.tid) || !/^\d{4}-\d{2}-\d{2}$/.test(p.date)))
        throw new Error('门禁状态结构无效，拒绝发送。');
      if (state.date !== chinaDate(now())) { state.date = chinaDate(now()); state.daily = 0; }
      // Thread & floor counts persist across dates. Follow-up replies count per floor
      // and do NOT consume the daily main-reply quota.
      const output = fn(state);
      const temp = stateFile + '.' + randomUUID() + '.tmp';
      fs.writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(temp, stateFile);
      return output;
    } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
  }
  function preflight(exec) {
    let sendAllowed = false;
    try { sendAllowed = allowSend(); } catch (error) { return '发送硬门禁策略不可用，拒绝发送：' + error.message; }
    const reason = denial(exec.name, exec.arguments, sendAllowed);
    if (reason) return reason;
    if (MEMORY_WRITES.has(exec.name)) {
      return memoryWriteDenial(exec.arguments?.content);
    }
    if (!REPLIES.has(exec.name) && !THREADS.has(exec.name)) return undefined;
    try {
      const input = exec.arguments || {};
      const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
      const { dailyLimit, threadLimit, followUpLimit, strictPunctuation } = resolveLimits(cfg);
      if (exec.name === 'tieba_reply_mention' && cfg.allowMentionReply === false)
        return '“被 @ 时回复”功能当前关闭（allowMentionReply=false）。不要重试，也不要因此结束本轮。请跳过 @ 跟进，继续从本吧主楼列表筛选符合条件的帖子并按需用 tieba_reply 回复主楼。';
      if (exec.name === 'tieba_reply_sub' && cfg.allowSubReply === false)
        return '“回复自己楼中楼”功能当前关闭（allowSubReply=false）。不要重试，也不要因此结束本轮。请跳过楼中楼跟进，继续从本吧主楼列表筛选符合条件的帖子并按需用 tieba_reply 回复主楼。';
      const bars = Array.isArray(cfg.bars) ? cfg.bars.map(String).map(s => s.trim()).filter(Boolean) : [];
      if (!bars.length) return '目标吧白名单 bars 为空，全部回复被拒绝。';
      if (THREADS.has(exec.name)) {
        if (cfg.allowNewThread !== true) return '发新帖开关未开启（allowNewThread=false），拒绝发送。';
        const kw = String(input.kw || '').trim();
        if (!kw || !bars.includes(kw)) return `发新帖目标吧不在 bars 白名单中：${kw || '未确认吧名'}。`;
        if (input.confirm !== true) return '公开发送必须显式 confirm: true。';
        const badContent = contentDenial(exec.name, input, cfg, { strictPunctuation });
        if (badContent) return badContent;
        return;
      }
      // Mention tool has no tid/kw arguments: use the last authenticated read-only
      // tieba_mentions / tieba_replyme result, never a model-supplied identity or fake thread id.
      const isFollowUp = FOLLOW_UPS.has(exec.name);
      const target = exec.name === 'tieba_reply_mention'
        ? mentions.get(String(input.postId))
        : (exec.name === 'tieba_reply_sub' ? input : input);
      if (!target) return '无法确认 @ 或评论回复目标，请先调用 tieba_mentions 或 tieba_replyme 获取真实 tid 与吧名。';
      const subTarget = exec.name === 'tieba_reply_sub' ? mentions.get(String(input.subId)) : null;
      const tid = String(target.tid || '').trim();
      if (!/^\d+$/.test(tid)) return '无法确认真实帖子 tid，拒绝发送。';
      const isOwner = Boolean(
        exec.name === 'tieba_reply_mention'
          ? target.isOwner
          : (exec.name === 'tieba_reply_sub'
            ? (subTarget && String(subTarget.tid || '') === tid && subTarget.isOwner)
            : ownerThreads.has(tid))
      );
      if (exec.name === 'tieba_reply_mention' && cfg.ownerOnlyMention === true && !isOwner)
        return '当前仅响应主人账号的 @（ownerOnlyMention=true），非主人呼叫被硬门禁拒绝。';
      let isMyThread = false;
      if (!isOwner && isFollowUp) {
        try {
          const dshSt = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
          isMyThread = Boolean(dshSt?.replied?.[tid]);
        } catch { /* ignore */ }
      }
      const kw = String(target.kw || target.fname || '').trim();
      if (!isOwner && !isMyThread && (!kw || !bars.includes(kw))) return `目标吧不在 bars 白名单中：${kw || '未确认吧名'}。`;
      let floorKey = '';
      if (isFollowUp) {
        const rawPid = exec.name === 'tieba_reply_mention'
          ? String((target.isFloor === true ? target.pid : target.quotePid) || target.pid || '').trim()
          : (input.pid ? String(input.pid).trim() : (input.floor != null ? `floor-${Number(input.floor) || 0}` : ''));
        if (!rawPid || !/^[a-zA-Z0-9_-]+$/.test(rawPid)) return '无法确认该楼层标识，拒绝发送追问回复。';
        floorKey = `${tid}:${rawPid}`;
      }
      if (input.confirm !== true) return '公开发送必须显式 confirm: true。';
      const badContent = contentDenial(exec.name, input, cfg, { strictPunctuation, isOwner, allowedTitles: threadTitles.get(tid) || [] });
      if (badContent) return badContent;
      const id = randomUUID();
      return transaction(state => {
        const pending = Object.values(state.pending);
        if (isFollowUp) {
          // Independent per-floor quota: does NOT consume daily main-reply budget!
          // Owner calls (authenticated isOwner from read tools) bypass followUpLimit.
          const pendingFloor = pending.filter(p => p.floorKey === floorKey).length;
          if (!isOwner && followUpLimit > 0 && Number(state.floors[floorKey] || 0) + pendingFloor >= followUpLimit)
            return `该帖此楼（${floorKey}）已回复 ${followUpLimit} 次，本楼追问额度已满。`;
          state.pending[id] = { tid, floorKey, kind: 'followup', date: state.date, tool: exec.name, at: now() };
        } else {
          const pendingMain = pending.filter(p => p.kind !== 'followup');
          if (state.daily + pendingMain.length >= dailyLimit)
            return `每日主楼总回复已达到 ${dailyLimit} 条上限（含待确认发送）。`;
          if (threadLimit > 0 && Number(state.threads[tid] || 0) + pendingMain.filter(p => p.tid === tid).length >= threadLimit)
            return `同帖已回复 ${threadLimit} 次，追问额度已满，请礼貌收手。`;
          state.pending[id] = { tid, kind: 'main', date: state.date, tool: exec.name, at: now() };
        }
        admitted.set(exec.token ?? exec, id);
      });
    } catch (error) { return '发送硬门禁不可用，拒绝发送：' + error.message; }
  }
  function recordSuccess(exec, result) {
    const value = resultValue(result);
    if (exec.name === 'tieba_thread' && value?.tid && value.hasOwnerFloor === true) {
      ownerThreads.set(String(value.tid), true);
    }
    if (exec.name === 'tieba_thread' && value?.tid) {
      const floor1 = Array.isArray(value.floors) ? value.floors.find(f => Number(f?.floor) === 1 || !f?.floor)?.text : '';
      const hot1 = Array.isArray(value.hotFloors) ? value.hotFloors.find(f => Number(f?.floor) === 1)?.text : '';
      const text = [value.title, value.text, value.content, value.firstPost, floor1, hot1].filter(v => typeof v === 'string').join(' ');
      const titles = [...text.matchAll(/《([^》]{1,80})》/gu)].map(m => m[1].trim()).filter(Boolean).slice(0, 20);
      if (titles.length) threadTitles.set(String(value.tid), [...new Set(titles)]);
    }
    if (exec.name === 'tieba_mentions' && value?.ok === true && Array.isArray(value.mentions)) {
      for (const item of value.mentions) {
        if (item.pid && item.tid) mentions.set(String(item.pid), item);
        if (item.isOwner && item.tid) ownerThreads.set(String(item.tid), true);
      }
    }
    if (exec.name === 'tieba_replyme' && value?.ok === true && Array.isArray(value.replies)) {
      for (const item of value.replies) {
        if (item.pid && item.tid) mentions.set(String(item.pid), item);
        if (item.isOwner && item.tid) ownerThreads.set(String(item.tid), true);
      }
    }
    if (exec.name === 'tieba_sub_replies' && value?.ok === true && Array.isArray(value.subs)) {
      for (const item of value.subs) if (item.id && value.tid) {
        const previous = mentions.get(String(item.id));
        const sameThread = previous && String(previous.tid) === String(value.tid) ? previous : {};
        // Sub-list responses omit the bar name: do not erase authenticated notification metadata.
        mentions.set(String(item.id), { ...sameThread, ...item, pid: String(item.id), tid: String(value.tid) });
      }
    }
    const key = exec.token ?? exec;
    const id = admitted.get(key);
    if (!id) return;
    // Keep a reservation on transport failures/unknown results: actual remote
    // delivery may have succeeded before the result was lost.
    if (value?.ok !== true && value?.ok !== false) return;
    transaction(state => {
      const reservation = state.pending[id];
      if (!reservation) return;
      if (value.ok === true) {
        if (reservation.kind === 'followup' && reservation.floorKey) {
          state.floors[reservation.floorKey] = Number(state.floors[reservation.floorKey] || 0) + 1;
        } else {
          state.daily += 1;
          state.threads[reservation.tid] = Number(state.threads[reservation.tid] || 0) + 1;
        }
      }
      delete state.pending[id];
    });
    admitted.delete(key);
  }
  return { preflight, recordSuccess, stateFile };
}
