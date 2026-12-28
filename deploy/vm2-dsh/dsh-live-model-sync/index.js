// Zero-hardcoding live model sync guard for DeepSeek Harness (0.2.2-rc.5).
// Migrates sessions off removed or upstream-404 models to ctx.agentDefaultModel.currentSelection().
// Valid non-default choices made by the user are never overwritten.

const MISSING_MODEL_RE = /model_not_found|is not supported by any configured account|unknown model|model .* does not exist|no such model/iu;

function routeKey(sel) {
  return sel && sel.provider && sel.model ? `${sel.provider}/${sel.model}` : '';
}

function sameRoute(a, b) {
  return Boolean(a && b && a.provider === b.provider && a.model === b.model);
}

export function isModelNotFoundFailure(failure) {
  if (!failure || typeof failure !== 'object') return false;
  const code = String(failure.code || '');
  const message = String(failure.message || '');
  if (code === 'NO_ADAPTER' || code === 'HTTP_404' || code === 'MODEL_NOT_FOUND') return true;
  return /\b404\b/u.test(message) && MISSING_MODEL_RE.test(message) || MISSING_MODEL_RE.test(message);
}

export async function isModelAvailable(llm, selection, deadRoutes) {
  if (!selection?.provider || !selection?.model) return false;
  if (deadRoutes.has(routeKey(selection))) return false;
  if (!llm) return true;
  if (typeof llm.listProviders === 'function') {
    const providers = llm.listProviders();
    if (Array.isArray(providers) && !providers.some((p) => (p?.id ?? p) === selection.provider)) {
      return false;
    }
  }
  if (typeof llm.listModels === 'function') {
    try {
      const models = await llm.listModels(selection.provider);
      if (Array.isArray(models) && models.length > 0) {
        return models.some((m) => (m?.id ?? m?.model ?? m) === selection.model);
      }
    } catch {
      // Fall through to resolveModelInfo.
    }
  }
  if (typeof llm.resolveModelInfo === 'function') {
    try {
      const info = await llm.resolveModelInfo(selection.provider, selection.model);
      return Boolean(info && info.provider === selection.provider && info.id === selection.model);
    } catch {
      return false;
    }
  }
  return true;
}

export function createLiveModelSync({ getDefault, getLlm, log = () => {}, now = () => Date.now(), deadTtlMs = 10 * 60_000 } = {}) {
  const deadRoutes = new Map();
  const pruneDead = () => {
    const t = now();
    for (const [k, exp] of deadRoutes.entries()) {
      if (exp <= t) deadRoutes.delete(k);
    }
  };
  const liveDeadSet = () => {
    pruneDead();
    return new Set(deadRoutes.keys());
  };
  const markDead = (sel) => {
    const key = routeKey(sel);
    if (key) deadRoutes.set(key, now() + deadTtlMs);
  };

  async function safeDefaultSelection() {
    const def = typeof getDefault === 'function' ? getDefault() : undefined;
    if (!def?.provider || !def?.model) return undefined;
    const ok = await isModelAvailable(getLlm?.(), def, liveDeadSet());
    return ok ? def : undefined;
  }

  async function healAgent(agent, reason) {
    if (!agent?.model?.current || !agent?.model?.select) return { changed: false, reason: 'no_model_api' };
    const current = agent.model.current();
    if (!current?.provider || !current?.model) return { changed: false, reason: 'no_current' };
    const llm = getLlm?.();
    const dead = liveDeadSet();
    if (await isModelAvailable(llm, current, dead)) return { changed: false, reason: 'current_ok' };
    const next = await safeDefaultSelection();
    if (!next) return { changed: false, reason: 'default_unavailable', from: routeKey(current) };
    if (sameRoute(current, next)) return { changed: false, reason: 'already_default', from: routeKey(current) };
    agent.model.select({
      provider: next.provider,
      model: next.model,
      ...(next.reasoningEffort ? { reasoningEffort: next.reasoningEffort } : {}),
    });
    log(`[dsh-live-model-sync] switched session=${agent.id || agent.session?.id || '?'} from=${routeKey(current)} to=${routeKey(next)} reason=${reason}`);
    return { changed: true, from: routeKey(current), to: routeKey(next), reason };
  }

  async function onRequestError(agent, provider, failure) {
    if (!isModelNotFoundFailure(failure)) return { action: 'none' };
    const current = agent?.model?.current?.();
    const failedSel = current?.provider === provider ? current : (current && provider ? { ...current, provider } : current);
    if (!failedSel?.provider || !failedSel?.model) return { action: 'none' };
    const next = await safeDefaultSelection();
    if (!next || sameRoute(failedSel, next)) return { action: 'none', reason: 'no_distinct_default' };
    markDead(failedSel);
    agent.model.select({
      provider: next.provider,
      model: next.model,
      ...(next.reasoningEffort ? { reasoningEffort: next.reasoningEffort } : {}),
    });
    log(`[dsh-live-model-sync] upstream 404/missing on ${routeKey(failedSel)}, migrated session=${agent.id || agent.session?.id || '?'} -> ${routeKey(next)}`);
    return { action: 'switched', from: routeKey(failedSel), to: routeKey(next) };
  }

  return { healAgent, onRequestError, deadRoutes, liveDeadSet };
}

export const inject = ['agents', 'agentDefaultModel', 'llm'];

export function apply(ctx) {
  const logger = ctx.logger ? (msg) => ctx.logger.warn(msg) : (msg) => console.warn(msg);
  const sync = createLiveModelSync({
    getDefault: () => ctx.agentDefaultModel?.currentSelection?.(),
    getLlm: () => ctx.llm,
    log: logger,
  });

  const attachAgent = (agent) => {
    if (!agent?.ctx?.effect) return;
    agent.ctx.effect(() => {
      const offErr = agent.ctx.on('agent/request-error', async (payload, next) => {
        try {
          await sync.onRequestError(agent, payload?.provider, payload?.failure);
        } catch (err) {
          logger(`[dsh-live-model-sync] request-error handler failed: ${err?.message || err}`);
        }
        return next();
      });
      return () => { offErr?.(); };
    }, 'dsh-live-model-sync agent listener');
  };

  ctx.effect(() => {
    // Also heal any already-live agents immediately on plugin reload.
    for (const agent of ctx.agents?.list?.() ?? []) {
      attachAgent(agent);
      void sync.healAgent(agent, 'plugin_load').catch(() => {});
    }
    const offCreated = ctx.on('agent/created', async (agent) => {
      attachAgent(agent);
      try {
        await sync.healAgent(agent, 'agent_created');
      } catch (err) {
        logger(`[dsh-live-model-sync] agent_created check failed: ${err?.message || err}`);
      }
    });
    const offPre = ctx.on('agent/pre-step', async (payload, next) => {
      const agent = payload?.agent;
      if (agent) {
        try {
          await sync.healAgent(agent, 'pre_step');
        } catch (err) {
          logger(`[dsh-live-model-sync] pre_step check failed: ${err?.message || err}`);
        }
      }
      return next();
    });
    return () => {
      offCreated?.();
      offPre?.();
    };
  }, 'dsh-live-model-sync lifecycle');
}
