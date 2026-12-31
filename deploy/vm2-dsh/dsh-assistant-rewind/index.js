import { randomUUID } from 'node:crypto';

export const inject = ['connection'];

const HEALTH_PATH = '/api/dsh-assistant-rewind/v1/health';
const REWIND_PATH = '/api/dsh-assistant-rewind/v1/rewind';
const MARKER_SOURCE = Object.freeze({ kind: 'dsh-rewind' });
const MARKER_CONTENT = Object.freeze([Object.freeze({ type: 'text', text: '(empty message)' })]);
const NON_TURN_USER_SOURCES = new Set(['time-context', 'runtime-context', 'compact-checkpoint', 'model-selection', 'dsh-rewind']);

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function readJson(request) {
  const txt = await request.text();
  if (!txt) return null;
  try { return JSON.parse(txt); } catch { return null; }
}

/**
 * Find the earliest surface sequence belonging to the turn that contains `messageId`
 * (or the assistant message itself when no preceding user/message exists in that turn).
 * Works for BOTH human `source.kind === 'user'` messages AND channel-injected messages
 * such as `source.kind === 'aurabot'`.
 */
export function planAssistantRewind(events, surface, messageId) {
  if (!Array.isArray(events) || !Array.isArray(surface) || typeof messageId !== 'string' || !messageId) {
    return { ok: false, status: 400, error: 'INVALID_REQUEST', message: '缺少有效的消息 ID' };
  }
  const bySeq = new Map();
  let targetIdx = -1;
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!ev || typeof ev.seq !== 'number') continue;
    bySeq.set(ev.seq, ev);
    if (ev.type === 'assistant/message' && ev.data) {
      // DSH stores the message UUID at `data.message.id` (keep `data.id` fallback for tests/older shapes)
      const evMsgId = ev.data.message?.id ?? ev.data.id;
      if (evMsgId === messageId) {
        targetIdx = i;
      }
    }
  }
  if (targetIdx === -1) {
    return { ok: false, status: 404, error: 'MESSAGE_NOT_FOUND', message: '未找到对应的助手消息' };
  }
  const assistantEv = events[targetIdx];
  const turn = assistantEv.data?.turn;

  // Walk backwards to the start of this turn so we also remove the triggering user/channel message
  // (e.g. `aurabot` or `user` message), stopping at previous turn boundary or turn/start.
  let startSeq = assistantEv.seq;
  for (let i = targetIdx - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev) continue;
    if (ev.type === 'turn/end') break;
    if (ev.type === 'turn/start') break;
    if (ev.type === 'user/message') {
      const kind = ev.data?.source?.kind;
      if (kind === 'dsh-rewind' || kind === 'compact-checkpoint') break;
      if (!NON_TURN_USER_SOURCES.has(kind)) {
        // Triggering user/channel message for this turn
        startSeq = ev.seq;
        break;
      }
    }
  }

  // Find the first surface seq >= startSeq
  let surfaceIndex = surface.indexOf(startSeq);
  if (surfaceIndex === -1) {
    surfaceIndex = surface.findIndex((s) => s >= startSeq);
  }
  if (surfaceIndex === -1) {
    surfaceIndex = surface.indexOf(assistantEv.seq);
  }
  if (surfaceIndex === -1) {
    return { ok: false, status: 409, error: 'NOT_ON_SURFACE', message: '该消息已被压缩或不在当前上下文中，无法回退' };
  }

  const shadowedSeqs = surface.slice(surfaceIndex);
  if (!shadowedSeqs.length) {
    return { ok: false, status: 409, error: 'EMPTY_SLICE', message: '没有可回退的内容' };
  }

  // Try extracting preview text from the triggering user/aurabot message if available
  const startEv = bySeq.get(startSeq);
  let withdrawnText = '';
  if (startEv && startEv.type === 'user/message' && Array.isArray(startEv.data?.content)) {
    withdrawnText = startEv.data.content
      .map((b) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : ''))
      .join('')
      .trim();
  }

  return {
    ok: true,
    status: 200,
    turn,
    targetSeq: startSeq,
    assistantSeq: assistantEv.seq,
    surfaceStart: shadowedSeqs[0],
    surfaceEnd: shadowedSeqs[shadowedSeqs.length - 1],
    shadowedSeqs,
    withdrawnText: withdrawnText.slice(0, 2000),
  };
}

async function waitForIdle(agent, timeoutMs = 8000) {
  if (!agent || agent.status === 'idle') return true;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (agent.status === 'idle') return true;
    await new Promise((r) => setTimeout(r, 80));
  }
  return agent.status === 'idle';
}

export function apply(ctx) {
  ctx.inject(['connection'], (scope) => {
    const connection = scope.connection;
    if (!connection?.fetch?.register) return;

    scope.effect(() => connection.fetch.register({
      path: HEALTH_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => json({ ok: true, version: '1.0.0' }),
    }), 'dsh-assistant-rewind health route');

    scope.effect(() => connection.fetch.register({
      path: REWIND_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJson(request);
        const sessionId = body?.sessionId;
        const messageId = body?.messageId;
        if (typeof sessionId !== 'string' || !sessionId || typeof messageId !== 'string' || !messageId) {
          return json({ ok: false, error: 'INVALID_REQUEST', message: '参数不完整' }, 400);
        }
        const agents = scope.get?.('agents');
        const agent = agents?.get?.(sessionId);
        if (!agent || !agent.session) {
          return json({ ok: false, error: 'SESSION_NOT_LIVE', message: '会话当前未加载，请先打开该会话再重试' }, 409);
        }
        const session = agent.session;
        try {
          if (agent.status !== 'idle') {
            if (typeof agent.cancel === 'function') {
              await Promise.resolve(agent.cancel({ kind: 'user' }, { keepInbox: true })).catch(() => {});
            }
            const idle = await waitForIdle(agent);
            if (!idle) {
              return json({ ok: false, error: 'TURN_RUNNING', message: '当前回复尚未停止，请稍后再回退' }, 409);
            }
          }
          const events = session.snapshotEvents();
          // DSH 0.2.2-rc.5 exposes surface seqs at `session.surface.nodes` (not a function!).
          const surfaceRaw = session.surface?.nodes;
          const surfaceSeqs = Array.isArray(surfaceRaw)
            ? surfaceRaw
            : (Array.isArray(session.surface) ? session.surface : []);
          const plan = planAssistantRewind(events, surfaceSeqs, messageId);
          if (!plan.ok) {
            return json(plan, plan.status || 400);
          }

          // Clear pending steering messages if present
          try {
            if (agent.inbox?.nextStep) {
              for (const msg of [...agent.inbox.nextStep]) agent.inbox.remove(msg.id);
            }
          } catch {}

          // Append standard dsh-rewind marker using surfaceOp replace so both model context
          // AND conversation UI roll back immediately (append-only, never corrupts log!).
          // Built without importing @deepseek-ai/dsh-llm so the plugin stays zero-dependency!
          const marker = {
            id: randomUUID(),
            role: 'user',
            content: MARKER_CONTENT.map((b) => ({ ...b })),
            source: { ...MARKER_SOURCE },
          };
          session.append('user/message', marker, {
            surfaceOp: {
              op: 'replace',
              startSeq: plan.surfaceStart,
              endSeq: plan.surfaceEnd,
            },
            sourceEventSeqs: [...plan.shadowedSeqs],
          });

          return json({
            ok: true,
            sessionId,
            messageId,
            rewoundCount: plan.shadowedSeqs.length,
            targetSeq: plan.targetSeq,
          });
        } catch (err) {
          ctx.logger?.error?.(`[dsh-assistant-rewind] failed: ${err?.message || err}`);
          return json({ ok: false, error: 'INTERNAL', message: String(err?.message || err) }, 500);
        }
      },
    }), 'dsh-assistant-rewind rewind route');
  });
}
