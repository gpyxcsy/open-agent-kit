// Container-only HTTP adapter for the unchanged loopback-only QQ service.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const hopHeaders = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
function cleanHeaders(headers) {
  const result = { ...headers };
  for (const key of [...hopHeaders, ...(headers.connection || '').split(',').map(value => value.trim().toLowerCase())]) delete result[key];
  return result;
}

export function createRelay({ gatewayUrl, gatewayToken, adminToken }) {
  const base = new URL(gatewayUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) throw new Error('Invalid gateway URL');
  return createServer((incoming, outgoing) => {
    const path = incoming.url;
    const isGateway = ['/mcp/philosophy', '/v1/memory/extract'].includes(path);
    if (!isGateway && !path.startsWith('/api/acl/')) {
      outgoing.writeHead(404).end();
      incoming.resume();
      return;
    }
    const headers = cleanHeaders(incoming.headers);
    headers.host = base.host;
    headers.authorization = `Bearer ${isGateway ? gatewayToken : adminToken}`;
    const request = (base.protocol === 'https:' ? httpsRequest : httpRequest)(new URL(path, base), {
      method: incoming.method, headers, timeout: 90000,
    }, response => {
      outgoing.writeHead(response.statusCode, cleanHeaders(response.headers));
      response.pipe(outgoing);
      response.on('error', () => outgoing.destroy());
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.on('aborted', () => request.destroy());
    outgoing.on('close', () => request.destroy());
    incoming.pipe(request);
  });
}

export async function main(env = process.env) {
  const directory = env.OAK_QQ_DATA_DIR;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const configPath = join(directory, 'config.json');
  if (!existsSync(configPath)) {
    const owner = env.OAK_QQ_OWNER || '';
    if (!/^\d{1,128}$/.test(owner)) throw new Error('Set OAK_QQ_OWNER to a numeric QQ owner ID');
    writeFileSync(configPath, JSON.stringify({ owner, settings: {}, history: {} }), { mode: 0o600, flag: 'wx' });
  }
  const personaPath = join(directory, 'persona.md');
  if (!existsSync(personaPath)) writeFileSync(personaPath, `${env.OAK_QQ_PERSONA || 'OAK QQ memory sidecar'}\n`, { mode: 0o600, flag: 'wx' });
  const relay = createRelay({ gatewayUrl: env.GATEWAY_URL || 'http://gateway:8000', gatewayToken: env.GATEWAY_API_TOKEN, adminToken: env.OAK_ACL_ADMIN_TOKEN || env.ADMIN_TOKEN });
  await new Promise((resolve, reject) => { relay.once('error', reject); relay.listen(8000, '127.0.0.1', resolve); });
  const childEnv = { ...env, OAK_ACL_ADMIN_URL: 'http://127.0.0.1:8000', OAK_EXTRACT_ADMIN_URL: 'http://127.0.0.1:8000', OAK_PHILOSOPHY_MCP_URL: 'http://127.0.0.1:8000/mcp/philosophy' };
  if (!childEnv.OAK_QQ_MODEL_URL && !childEnv.OAK_QQ_MODEL_ID) {
    delete childEnv.OAK_QQ_MODEL_URL;
    delete childEnv.OAK_QQ_MODEL_ID;
  }
  const child = spawn(process.execPath, ['/app/deploy/vm2-dsh/oak-qq/service.mjs'], { env: childEnv, stdio: 'inherit' });
  let stopping = false;
  let deadline;
  const stop = signal => {
    if (stopping) return;
    stopping = true;
    relay.close();
    child.kill(signal);
    deadline = setTimeout(() => { child.kill('SIGKILL'); relay.closeAllConnections(); }, 10000);
    deadline.unref();
  };
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => stop(signal));
  child.once('error', () => stop('SIGTERM'));
  child.once('exit', (code, signal) => {
    clearTimeout(deadline);
    relay.close();
    relay.closeAllConnections();
    process.exitCode = stopping && ['SIGTERM', 'SIGINT'].includes(signal) ? 0 : (code ?? 1);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error('QQ container startup failed'); process.exitCode = 1; });
}
