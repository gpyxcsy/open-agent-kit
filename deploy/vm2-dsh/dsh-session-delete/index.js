import { rm, readFile, rename, writeFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, sep } from 'node:path';

export const inject = ['connection'];

const DELETE_PATH = '/api/dsh-session-delete/v1/delete';
const HEALTH_PATH = '/api/dsh-session-delete/v1/health';
const SAFE_SESSION_ID_RE = /^session-[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function resolveDshHome(ctx) {
  const envHome = process.env.DSH_HOME;
  if (typeof envHome === 'string' && envHome.trim()) return resolve(envHome.trim());
  const cfgHome = ctx.get?.('homePaths')?.home;
  if (typeof cfgHome === 'string' && cfgHome.trim()) return resolve(cfgHome.trim());
  return '/var/lib/open-agent-kit/dsh';
}

function isInside(parent, target) {
  const base = resolve(parent);
  const full = resolve(target);
  return full.startsWith(base + sep);
}

async function readJsonBody(request) {
  const text = await request.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  await writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, filePath);
}

async function findSessionDirs(sessionsRoot, sessionId) {
  const found = [];
  if (!existsSync(sessionsRoot)) return found;
  const projects = await readdir(sessionsRoot, { withFileTypes: true });
  for (const proj of projects) {
    if (!proj.isDirectory()) continue;
    const candidate = resolve(sessionsRoot, proj.name, sessionId);
    if (isInside(sessionsRoot, candidate) && existsSync(candidate)) {
      found.push(candidate);
    }
  }
  return found;
}

async function removeFromWorkspaceJson(workspaceJsonPath, sessionId) {
  if (!existsSync(workspaceJsonPath)) return { updated: false };
  const raw = await readFile(workspaceJsonPath, 'utf8');
  const data = JSON.parse(raw);
  let changed = false;

  if (data.global && Array.isArray(data.global.archivedSessionIds)) {
    const next = data.global.archivedSessionIds.filter((id) => id !== sessionId);
    if (next.length !== data.global.archivedSessionIds.length) {
      data.global.archivedSessionIds = next;
      changed = true;
    }
  }
  if (data.global && Array.isArray(data.global.pinnedSessionIds)) {
    const next = data.global.pinnedSessionIds.filter((id) => id !== sessionId);
    if (next.length !== data.global.pinnedSessionIds.length) {
      data.global.pinnedSessionIds = next;
      changed = true;
    }
  }
  if (data.tables && data.tables.workspaces && typeof data.tables.workspaces === 'object') {
    for (const rec of Object.values(data.tables.workspaces)) {
      if (rec && Array.isArray(rec.sessionIds)) {
        const next = rec.sessionIds.filter((id) => id !== sessionId);
        if (next.length !== rec.sessionIds.length) {
          rec.sessionIds = next;
          rec.updatedAt = new Date().toISOString();
          changed = true;
        }
      }
    }
  }
  if (changed) {
    await atomicWriteJson(workspaceJsonPath, data);
  }
  return { updated: changed };
}

async function removeFromWorkspaceRegistry(ctx, sessionId) {
  const ws = ctx.get?.('workspaceRegistry');
  if (!ws) return;
  try {
    if (typeof ws.unpinSession === 'function') await ws.unpinSession(sessionId).catch(() => {});
    if (typeof ws.unarchiveSession === 'function') await ws.unarchiveSession(sessionId).catch(() => {});
    if (typeof ws.list === 'function') {
      for (const entity of ws.list()) {
        if (entity && typeof entity.detachSession === 'function') {
          await entity.detachSession(sessionId).catch(() => {});
        }
      }
    }
    // Wait briefly for workspaceRegistry's internal write queue, then ensure archive list is clean
    if (ws.archivedSessionIds?.includes?.(sessionId) && typeof ws.unarchiveSession === 'function') {
      await ws.unarchiveSession(sessionId).catch(() => {});
    }
  } catch (err) {
    ctx.logger?.warn?.(`[dsh-session-delete] workspaceRegistry cleanup warning: ${err?.message || err}`);
  }
}

async function removeFromAurabotSessions(dshHome, sessionId) {
  const path = resolve(dshHome, 'plugins-data', 'aurabot', 'sessions.json');
  if (!existsSync(path)) return false;
  try {
    const raw = await readFile(path, 'utf8');
    const data = JSON.parse(raw);
    const chats = data?.chats;
    if (!chats || typeof chats !== 'object') return false;
    let changed = false;
    for (const [chatId, entry] of Object.entries(chats)) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.sessionId === sessionId) {
        delete chats[chatId];
        changed = true;
        continue;
      }
      if (entry.sessions && typeof entry.sessions === 'object') {
        for (const [mode, sid] of Object.entries(entry.sessions)) {
          if (sid === sessionId) {
            delete entry.sessions[mode];
            changed = true;
          }
        }
      }
    }
    if (changed) await atomicWriteJson(path, data);
    return changed;
  } catch {
    return false;
  }
}

async function removeFromLiveServices(ctx, sessionId) {
  // 1) Stop active turn & jobs via workspace/session-stop waterfall/parallel event
  try {
    if (typeof ctx.parallel === 'function') {
      await ctx.parallel('workspace/session-stop', { sessionId }).catch(() => {});
    }
  } catch {}

  // 2) Cancel running agent if still attached (do NOT leave session archived in workspace!)
  const agents = ctx.get?.('agents');
  if (agents && typeof agents.get === 'function') {
    const agent = agents.get(sessionId);
    if (agent) {
      try {
        if (agent.status === 'running' && typeof agent.cancel === 'function') {
          await Promise.resolve(agent.cancel({ kind: 'user' })).catch(() => {});
        }
      } catch {}
    }
  }

  // 3) Dispose live session handle through store/registry if available, then notify listeners
  const sessions = ctx.get?.('sessions');
  const liveSession = sessions?.get?.(sessionId);
  if (liveSession) {
    try {
      ctx.emit?.('session/disposed', liveSession);
    } catch {}
  }
  try {
    ctx.emit?.('api-session/removed', sessionId);
  } catch {}
}

export async function deleteSessionById(ctx, sessionId, dshHomeOverride) {
  if (typeof sessionId !== 'string' || !SAFE_SESSION_ID_RE.test(sessionId)) {
    return { ok: false, status: 400, error: 'INVALID_SESSION_ID', message: '无效的会话 ID' };
  }
  const dshHome = dshHomeOverride ? resolve(dshHomeOverride) : resolveDshHome(ctx);
  const sessionsRoot = resolve(dshHome, 'sessions');
  const storagesRoot = resolve(dshHome, 'storages');
  const projCachePath = resolve(storagesRoot, 'session_projcache', 'sessions', `${sessionId}.json`);
  const rewindDir = resolve(dshHome, 'rewind-snapshots', sessionId);
  const workspaceJsonPath = resolve(storagesRoot, 'workspace.json');

  // Stop active work and detach from workspace registry first
  await removeFromLiveServices(ctx, sessionId);
  await removeFromWorkspaceRegistry(ctx, sessionId);

  const removedPaths = [];

  // Delete session log directories on disk
  const sessionDirs = await findSessionDirs(sessionsRoot, sessionId);
  for (const dir of sessionDirs) {
    if (isInside(sessionsRoot, dir)) {
      await rm(dir, { recursive: true, force: true });
      removedPaths.push(dir);
    }
  }

  // Delete projection cache record
  if (isInside(storagesRoot, projCachePath) && existsSync(projCachePath)) {
    await rm(projCachePath, { force: true });
    removedPaths.push(projCachePath);
  }

  // Delete rewind snapshots for this session
  if (isInside(resolve(dshHome, 'rewind-snapshots'), rewindDir) && existsSync(rewindDir)) {
    await rm(rewindDir, { recursive: true, force: true });
    removedPaths.push(rewindDir);
  }

  // Clean workspace.json fallback in case registry didn't detach a stale id
  const wsJsonRes = await removeFromWorkspaceJson(workspaceJsonPath, sessionId).catch(() => ({ updated: false }));

  // Clean aurabot sessions.json binding so deleted QQ chats don't point to a ghost sessionId
  const aurabotUpdated = await removeFromAurabotSessions(dshHome, sessionId);

  // Clean SQLite sessionQuery index if present
  const sq = ctx.get?.('sessionQuery');
  if (sq && typeof sq.remove === 'function') {
    await sq.remove(sessionId).catch(() => {});
  }

  return {
    ok: true,
    status: 200,
    sessionId,
    removedCount: removedPaths.length,
    workspaceUpdated: Boolean(wsJsonRes.updated),
    aurabotUpdated,
  };
}

export function apply(ctx) {
  ctx.inject(['connection'], (scope) => {
    const connection = scope.connection;
    if (!connection?.fetch?.register) return;

    scope.effect(() => connection.fetch.register({
      path: HEALTH_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => jsonResponse({ ok: true, version: '1.0.0' }),
    }), 'dsh-session-delete health route');

    scope.effect(() => connection.fetch.register({
      path: DELETE_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request);
        if (!body || body.confirm !== true) {
          return jsonResponse({ ok: false, error: 'CONFIRM_REQUIRED', message: '请先确认删除操作' }, 400);
        }
        const sessionId = body.sessionId;
        try {
          const result = await deleteSessionById(scope, sessionId);
          return jsonResponse(result, result.status || (result.ok ? 200 : 400));
        } catch (err) {
          ctx.logger?.error?.(`[dsh-session-delete] failed for ${sessionId}: ${err?.message || err}`);
          return jsonResponse({ ok: false, error: 'INTERNAL', message: String(err?.message || err) }, 500);
        }
      },
    }), 'dsh-session-delete delete route');
  });
}
