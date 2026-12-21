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
export const chinaDate = (now = Date.now()) => new Date(now + 8 * 3600000).toISOString().slice(0, 10);
// A draft gets a specific rejection and can be rewritten before any send occurs.
export const DEFENSIVE_PHRASES = Object.freeze(['但这并不代表', '这并不意味着', '不能一概而论',
  '这不代表', '这不意味着', '并不代表', '并不意味着', '也不等于', '并不等于',
  '不必然意味着', '不意味着', '不能据此证明', '不能简单地将', '不能片面地认为',
  '不能以偏概全', '以偏概全地', '非黑即白地', '需要强调的是', '需要说明的是',
  '反对必要的逻辑限定', '支持冗余表达', '尚未穷尽所有可能', '并非没有价值',
  '不能简单否定', '不能全盘肯定', '不能全盘否定', '存在一定合理性但也有局限', '需要指出的是',
  '综上所述', '总的来说', '总而言之', '简而言之', '值得注意的是', '作为AI', '作为助手',
  '希望对你有帮助', '如有疑问', '库里没翻到', '只能按已有资料说到这', '资料库中暂无对应原文',
  '早就讲透了', '早就说透了', '讲得很明白', '说得很明白', '写得很清楚', '写得清清楚楚',
  '早就拆穿了', '早就点破了', '早就说破了',
  '应当收回', '收回前面的观点', '收回之前的话', '我承认我错了', '确实是我说错了', '确实是我写错了',
  '是我没说清', '是我没讲清', '我检讨', '算我错', '算我说错了', '你说得对', '你是对的',
  '刚才写得太略', '确实写得太略', '算笔账', '这本账', '算一算账',
  '算明白账', '看清', '看透', '摸到门道', '归根结底',
  '死死', '压根', '稳稳', '根子在', '挖根子', '顺着这个', '顺着问', '老死结', '死结']);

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

function contentDenial(name, input, cfg, { strictPunctuation = true, isOwner = false } = {}) {
  if (typeof input.content !== 'string' || !input.content.trim()) return '回复正文必须是非空纯文本。';
  let body = input.content.trim();
  if (input.imageId) return '仅允许纯文本，禁止带图回复。';
  if (name === 'tieba_reply') {
    const who = String(input.mention || (cfg.mentionEvery ? cfg.mention : '') || '').trim();
    if (who && !body.includes('@' + who)) body += ' @' + who + ' ';
  }
  const limit = name === 'tieba_reply' ? 1800 : (THREADS.has(name) ? 2000 : (isOwner ? 500 : 300));
  if ([...body].length > limit) return `回复超过 ${limit} 字硬上限（含追加的 @ 昵称）。`;
  if (/\*\*|(?:^|\n)\s*(?:#{1,6}\s|>\s|[-*+]\s|\d+\.\s)|\[[^\]]*\]\([^)]*\)|```|~~~|`|<\/?[a-z][^>]*>/im.test(body))
    return '仅允许纯文本，禁止 Markdown、代码块或 HTML。';
  if (/https?:\/\/|www\./i.test(body)) return '禁止公开回复包含外链。';
  const tone = body.normalize('NFKC').replace(/[\s\u200b-\u200f\u202a-\u202e\u2060\ufeff]/gu, '').toLowerCase();
  const phrase = DEFENSIVE_PHRASES.find(item => tone.includes(item.toLowerCase()));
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
  // Reject old inline quote+paren-citation pattern like “……”（《书名》） across all public replies!
  if (/[“"][^“”\n]{4,240}[”"]\s*[（(][^\n）)]*《[^》\n]+》[^\n）)]*[）)]/u.test(body)) {
    return '禁止使用“……”（《》）这种行内括号引文格式！主楼请用 [E1]、[E2] 标在句末并在最末尾列 E1 —— 出处；楼中楼请直接用自己的话表达，不带括号引文。';
  }
  // Reject any quotation marks or colons in the reply body (title lines E1 —— 出处 are excluded).
  // Quotes/colons in this error message are only explanatory and are not examples to copy.
  const bodyWithoutTail = body.replace(/^E\d+\s*[—–-]{1,2}\s*[^\n]*$/gm, '');
  const quoteChars = (bodyWithoutTail.match(/[“”"‘’]/g) || []).length;
  const colonCount = (bodyWithoutTail.match(/[：:]/g) || []).length;
  if (quoteChars > 0) {
    return '正文不能使用引号。请去掉双引号和单引号，普通词直接写出来，书名用书名号《》后重试。';
  }
  if (colonCount > 0) {
    return '正文不能使用冒号。请改成连贯的逗号和句号大白话，不要用冒号引出解释或并列条目后重试。';
  }
  // Reject opening with a verdict / summary / conclusion / post-recap in the first paragraph
  const firstPara = bodyWithoutTail.trim().split(/\n\s*\n/)[0].trim();
  const firstSentence = firstPara.split(/[。！？]/)[0].trim();
  const openingConclusion = /^(?:批驳|戳破|抨击)[^。！？\n]{0,40}(?:方向很准|很扎实|切入点)|^你这(?:几条|三点|篇|种说法|观点)[^。！？\n]{0,35}(?:踩在|滑出|混为一谈|搞反|错|正好)|^把[^。！？\n]{0,55}(?:理解成|等同于|混为一谈|混成一团|看成|说成|当作|当成)[^。！？\n]{0,50}(?:本身|就已经|就是|是先把|是把|确实|滑进|拆成|站不住|偏了|错了|同样)|^你遇到的[^。！？\n]{0,40}(?:其实|正好)|^拿[^。！？\n]{0,40}(?:确实戳中|这其实)|^你(?:的理解|这个说法|这句|的直觉)[^。！？\n]{0,20}(?:是对的|准确|正确|没错|非常准|很准)|^(?:网络上|网上|现实中)?(?:常|经常)?有人把[^。！？\n]{0,50}当成铁律|^(?:帖子底下|帖子里|楼里|主帖里?)有人(?:聊起|提到|说|问)|^看到你(?:专门|去|把)[^。！？\n]{0,40}(?:查了|翻了|核对)/u.test(firstSentence)
    || /其实(?:就是|是把|是|对应|非常|很)|往往是因为|说白了就是|本质上就是|本身就是|其实是|看反了|搞反了|踩偏了|说偏了|站不住脚|不成立|荒谬的|错了|很扎实|很准|非常准|说得对|有道理|切中|一针见血|给改写掉了|是先把|同样漏掉了|拆成互不相干|滑进了/u.test(firstSentence)
    || /(?:主帖|楼主|这(?:个|种)(?:画面|问题|感觉|现象|情况|说法)|这件事|这句|这里头|这里面)[^。！？\n]{0,35}(?:正好触及|恰恰说明|背后其实|其实夹着|正好说明|揭示了|反映出|指向了|矛盾|冲突|根源|已经悄悄|套进了|摆出的(?:整条|全部)?(?:思考)?线索)/u.test(firstPara)
    || /很容易给人一种[^。！？\n]{1,25}的感觉|能看得出是在[^。！？\n]{1,25}(?:认真|琢磨|思考)|(?:很多人|不少人)(?:会)?下意识以为|这就是主帖(?:摆出的|讲的|说的)|(?:^|[；;]\s*)反过来(?:认为|觉得|说)[^。！？\n]{0,55}(?:同样|也)(?:漏掉了|错了|偏了|站不住)/u.test(firstPara);
  if ((name === 'tieba_reply' || FOLLOW_UPS.has(name)) && openingConclusion) {
    return '第一段违反开头不先摆结论或不复述/概述原帖的要求（不要写“把……当作……确实……反过来……”“把……说成……这是把……”“帖子底下有人聊起……”）。请删掉第一段的评价定性或各打五十大板式总结，直接从具体的历史事实、客观生产条件或疑问切入点开讲。';
  }
  // Reject "把" overuse (e.g. >=4 occurrences of "把" in main reply or >=3 in short sub-reply)
  const baCount = (bodyWithoutTail.match(/把/gu) || []).length;
  const maxBa = name === 'tieba_reply' ? 3 : 2;
  if ((name === 'tieba_reply' || FOLLOW_UPS.has(name)) && baCount > maxBa) {
    return `正文里“把”字句过多（出现了 ${baCount} 次“把”），容易显得说教绕口。请把多余的“把 A 当成/拆成/说成 B”改写成直接的主谓陈述句（全篇最多保留 ${maxBa} 个“把”字）。`;
  }
  // Enforce E1/E2 bibliography pairing on main replies, and forbid [E1]/tail lists in sub-replies/mentions
  if (FOLLOW_UPS.has(name) && (/\[E\d+\]/.test(body) || /^E\d+\s*[—–-]{1,2}\s*\S+/m.test(body))) {
    return '楼中楼与 @ 回复要简洁直接，不能带 [E1] 标注或末尾出处清单，请把论据直接融进大白话里。';
  }
  if (name === 'tieba_reply') {
    const inlineTags = [...new Set((body.match(/\[E(\d+)\]/g) || []).map(m => m.slice(2, -1)))];
    const tailTags = [...new Set((body.match(/^E(\d+)\s*[—–-]{1,2}\s*\S+/gm) || []).map(l => /^E(\d+)/.exec(l)[1]))];
    if (inlineTags.some(n => !tailTags.includes(n))) {
      return '主楼正文使用了 [E1] 等标注，请在回复最末尾另起一段逐一补齐对应的 `E1 —— 出处` 明细。';
    }
    if (tailTags.some(n => !inlineTags.includes(n))) {
      return '主楼末尾列出了正文里未标注的出处编号，请只保留正文实际用到的 [E1] 对应出处。';
    }
  }
  // Reject long single-block walls of text on main replies (>220 chars without any newline)
  if (name === 'tieba_reply' && [...body].length > 220 && !body.includes('\n')) {
    return '主楼回复字数较多时请多换行分段（每讲完一个小意思就换行/空行），不要一整大段糊在一起。';
  }
  // Allow natural Chinese/ASCII punctuation + [E1] citations + "E1 —— 出处" lines; reject emoji / odd symbols.
  if (strictPunctuation) {
    const strippedMentions = body.replace(/@\S+/g, '');
    const badPunct = strippedMentions.match(/[^\u4e00-\u9fff\u3400-\u4dbfa-zA-Z0-9\s，。！？、：；“”‘’《》（）…—·\[\]\(\)\/\-~,\.!?:;'"%+\-=]/gu);
    if (badPunct) {
      const uniq = [...new Set(badPunct)].slice(0, 6).join(' ');
      return `公开回帖包含不支持的特殊符号：${uniq}`;
    }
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
    if (reason || (!REPLIES.has(exec.name) && !THREADS.has(exec.name))) return reason;
    try {
      const input = exec.arguments || {};
      const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
      const { dailyLimit, threadLimit, followUpLimit, strictPunctuation } = resolveLimits(cfg);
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
      const badContent = contentDenial(exec.name, input, cfg, { strictPunctuation, isOwner });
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
