// Zero-hardcoding live model sync guard for DeepSeek Harness (0.2.2-rc.5).
// Migrates sessions off removed or upstream-404 models to ctx.agentDefaultModel.currentSelection().
// Valid non-default choices made by the user are never overwritten.

const MISSING_MODEL_RE = /model_not_found|is not supported by any configured account|unknown model|has no configured model|model .* does not exist|no such model/iu;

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
  if (code === 'NO_ADAPTER' || code === 'HTTP_404' || code === 'MODEL_NOT_FOUND' || code === 'UNKNOWN_MODEL') return true;
  return MISSING_MODEL_RE.test(message);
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

export function resolveEventAgent(arg) {
  if (!arg || typeof arg !== 'object') return undefined;
  return arg.agent && typeof arg.agent === 'object' ? arg.agent : arg;
}

export function apply(ctx) {
  const logger = (msg) => {
    try { ctx.logger?.warn?.(msg); } catch {}
    try { console.warn(msg); } catch {}
  };
  const info = (msg) => {
    try { ctx.logger?.info?.(msg); } catch {}
    try { console.info(msg); } catch {}
  };
  const sync = createLiveModelSync({
    getDefault: () => ctx.agentDefaultModel?.currentSelection?.(),
    getLlm: () => ctx.llm,
    log: logger,
  });

  const attached = new WeakSet();
  const attachAgent = (agent) => {
    if (!agent?.ctx?.effect || attached.has(agent)) return;
    attached.add(agent);
    agent.ctx.effect(() => {
      const offErr = agent.ctx.on('agent/request-error', async (payload, next) => {
        try {
          await sync.onRequestError(agent, payload?.provider, payload?.failure);
        } catch (err) {
          logger(`[dsh-live-model-sync] request-error handler failed: ${err?.message || err}`);
        }
        return next();
      });
      // Also catch UNKNOWN_MODEL thrown from llm.prepareCall before streaming starts.
      const offAgentErr = agent.ctx.on('agent/error', (payload) => {
        const err = payload?.error;
        const failure = err && typeof err === 'object' ? { code: err.code, message: err.message } : undefined;
        if (!isModelNotFoundFailure(failure)) return;
        const current = agent.model?.current?.();
        void sync.onRequestError(agent, current?.provider, failure).catch(() => {});
      });
      return () => {
        offErr?.();
        offAgentErr?.();
      };
    }, 'dsh-live-model-sync agent listener');
  };

  ctx.effect(() => {
    info('[dsh-live-model-sync] active (live model guard enabled)');
    const healAll = (reason) => {
      for (const agent of ctx.agents?.list?.() ?? []) {
        attachAgent(agent);
        void sync.healAgent(agent, reason).catch((err) => {
          logger(`[dsh-live-model-sync] ${reason} check failed: ${err?.message || err}`);
        });
      }
    };
    // Heal already-live agents immediately on plugin load/reload.
    healAll('plugin_load');
    // Heal live agents proactively whenever a provider's advertised catalog changes.
    const offModelsUpdated = ctx.on('llm/models-updated', () => {
      healAll('models_updated');
    });
    // DSH 0.2.2-rc.5 dispatches agent/created with payload { agent, source, signal }.
    // Because agents.announce() awaits this serially before the first turn, healing
    // here prevents UNKNOWN_MODEL on the very first message of a resumed session.
    const offCreated = ctx.on('agent/created', async (payload) => {
      const agent = resolveEventAgent(payload);
      if (!agent) return;
      attachAgent(agent);
      try {
        await sync.healAgent(agent, 'agent_created');
      } catch (err) {
        logger(`[dsh-live-model-sync] agent_created check failed: ${err?.message || err}`);
      }
    });
    const offPre = ctx.on('agent/pre-step', async (payload, next) => {
      const agent = resolveEventAgent(payload);
      if (agent) {
        attachAgent(agent);
        try {
          await sync.healAgent(agent, 'pre_step');
        } catch (err) {
          logger(`[dsh-live-model-sync] pre_step check failed: ${err?.message || err}`);
        }
      }
      return next();
    });
    return () => {
      offModelsUpdated?.();
      offCreated?.();
      offPre?.();
    };
  }, 'dsh-live-model-sync lifecycle');
}
