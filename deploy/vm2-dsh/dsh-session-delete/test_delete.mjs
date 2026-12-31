import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deleteSessionById } from './index.js';

const root = await mkdtemp(join(tmpdir(), 'dsh-session-delete-test-'));
try {
  const sid = 'session-test-1234';
  const keepSid = 'session-keep-5678';
  const sDir = join(root, 'sessions', '--proj--', sid);
  const kDir = join(root, 'sessions', '--proj--', keepSid);
  const cacheFile = join(root, 'storages', 'session_projcache', 'sessions', `${sid}.json`);
  const rewindDir = join(root, 'rewind-snapshots', sid);
  const wsPath = join(root, 'storages', 'workspace.json');
  const auraPath = join(root, 'plugins-data', 'aurabot', 'sessions.json');

  await mkdir(sDir, { recursive: true });
  await mkdir(kDir, { recursive: true });
  await mkdir(join(root, 'storages', 'session_projcache', 'sessions'), { recursive: true });
  await mkdir(join(root, 'plugins-data', 'aurabot'), { recursive: true });
  await mkdir(rewindDir, { recursive: true });
  await writeFile(join(sDir, 'session.v4.jsonl.zstd'), 'fake');
  await writeFile(join(kDir, 'session.v4.jsonl.zstd'), 'keep');
  await writeFile(cacheFile, '{}');
  await writeFile(join(rewindDir, 'meta.json'), '{}');
  await writeFile(auraPath, JSON.stringify({
    chats: {
      'private:123': { sessionId: sid, sessions: { live: sid }, title: 'QQ · test' },
      'group:456': { sessionId: keepSid, sessions: { live: keepSid }, title: 'QQ · keep' },
    },
  }));
  await writeFile(wsPath, JSON.stringify({
    unit: 'workspace',
    global: { initialized: true, workspaceIds: ['w1'], archivedSessionIds: [sid, keepSid], pinnedSessionIds: [sid] },
    tables: { workspaces: { w1: { path: '/p', title: 'p', sessionIds: [sid, keepSid], createdAt: 'x', updatedAt: 'x' } } },
  }));

  const events = [];
  const fakeCtx = {
    logger: { warn: () => {}, error: () => {} },
    parallel: async (ev, payload) => { events.push([ev, payload.sessionId]); },
    emit: (ev, payload) => { events.push([ev, typeof payload === 'string' ? payload : payload?.id]); },
    get: (name) => {
      if (name === 'sessions') return { get: (id) => id === sid ? { id } : undefined };
      return undefined;
    },
  };

  // Reject path traversal & bad ids
  const bad = await deleteSessionById(fakeCtx, '../etc/passwd', root);
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 400);

  // Valid deletion
  const res = await deleteSessionById(fakeCtx, sid, root);
  assert.equal(res.ok, true);
  assert.equal(res.removedCount, 3);
  assert.equal(res.workspaceUpdated, true);
  assert.equal(existsSync(sDir), false);
  assert.equal(existsSync(cacheFile), false);
  assert.equal(existsSync(rewindDir), false);
  assert.equal(existsSync(kDir), true);

  const wsAfter = JSON.parse(await readFile(wsPath, 'utf8'));
  assert.deepEqual(wsAfter.global.archivedSessionIds, [keepSid]);
  assert.deepEqual(wsAfter.global.pinnedSessionIds, []);
  assert.deepEqual(wsAfter.tables.workspaces.w1.sessionIds, [keepSid]);
  assert.equal(res.aurabotUpdated, true);
  const auraAfter = JSON.parse(await readFile(auraPath, 'utf8'));
  assert.equal(auraAfter.chats['private:123'], undefined);
  assert.equal(auraAfter.chats['group:456'].sessionId, keepSid);
  assert.ok(events.some(([ev, id]) => ev === 'api-session/removed' && id === sid));
  assert.ok(events.some(([ev, id]) => ev === 'workspace/session-stop' && id === sid));
  console.log('TEST PASSED: deleteSessionById');
} finally {
  await rm(root, { recursive: true, force: true });
}
