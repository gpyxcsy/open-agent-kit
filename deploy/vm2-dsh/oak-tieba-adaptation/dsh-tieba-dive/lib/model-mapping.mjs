import fs from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const PI = '@deepseek-ai/dsh-llm-pi-ai'
const LOCAL = '@deepseek-ai/dsh-credentials-local'
const MODEL = '@deepseek-ai/dsh-agent-default-model'
const PROVIDER_FIELDS = new Set(('apiKeyEnv displayName api baseURL models modelOverrides compat defaultContextWindow defaultMaxTokens defaultInput headers reasoning thinkingBudgets cacheRetention transport timeoutMs websocketConnectTimeoutMs streamIdleTimeoutMs maxRequestImageBytes maxRequestImages imageOffloadCountQuantum requestImagePixelBudget requestImageMaxBytes retryPolicy').split(' '))

export class ModelMappingError extends Error {
  constructor(code, message) { super(message); this.name = 'ModelMappingError'; this.code = code }
}
function fail(code, message) { throw new ModelMappingError(code, message) }
export function modelMappingPublicError(error) {
  return error instanceof ModelMappingError ? error.message : '模型映射失败：读取配置或写入私有运行目录失败，请检查服务账号权限。'
}
export function validateModelProfile(profile) {
  if (typeof profile !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(profile)) fail('MODEL_MAPPING_PROFILE', '模型映射失败：headless profile 名称不合法。')
  return profile
}
function plain(value) {
  if (value === undefined || value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number' && Number.isFinite(value)) return
  if (Array.isArray(value)) { value.forEach(plain); return }
  if (typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.hasOwn(value, '__jsExpr')) fail('MODEL_MAPPING_CONFIG', '模型映射失败：渠道配置含无法安全投影的动态值。')
  for (const v of Object.values(value)) plain(v)
}
function flatten(rows, blocked = false) {
  return rows.flatMap(row => {
    const disabled = blocked || (row.disabled !== undefined && row.disabled !== false)
    return [{ row, disabled }, ...(row.group && Array.isArray(row.config) ? flatten(row.config, disabled) : [])]
  })
}
function one(rows, name, code) {
  const found = rows.filter(item => item.row.name === name)
  if (found.length !== 1) fail(code, '模型映射失败：目标 profile 缺少唯一的必要模型或凭据插件。')
  return found[0]
}
function nonempty(value) { return typeof value === 'string' && value.length > 0 && !/[\u0000-\u001f]/.test(value) }

// Keep the compaction trigger inside a smaller summarizer window when routes differ.
// The 60% headroom leaves room for the summarizer's own prompt and response.
export function resolveCompactionOverride(config, mainWindow, auxWindow) {
  if (!config || !Number.isFinite(mainWindow) || !Number.isFinite(auxWindow) || auxWindow >= mainWindow) return undefined
  const configuredThreshold = Number(config.thresholdRatio)
  if (!Number.isFinite(configuredThreshold) || configuredThreshold <= 0) return undefined
  const safeThreshold = Math.max(0.03, Math.min(configuredThreshold,
    Math.floor((auxWindow * 0.6) / mainWindow * 100) / 100))
  const configuredRetain = Number(config.retainRatio)
  const retainRatio = Number.isFinite(configuredRetain)
    ? Math.max(0.02, Math.min(configuredRetain, Number((safeThreshold * 0.35).toFixed(2)), Number((safeThreshold - 0.01).toFixed(2))))
    : undefined
  return { thresholdRatio: safeThreshold, ...(retainRatio !== undefined && retainRatio < safeThreshold ? { retainRatio } : {}) }
}
function assertNoSecrets(route, secret) {
  const walk = value => {
    if (typeof value === 'string' && secret && value.includes(secret)) fail('MODEL_MAPPING_SECRET_CONFIG', '模型映射失败：渠道配置包含明文凭据，请改用 credentialRef。')
    if (value && typeof value === 'object') Object.values(value).forEach(walk)
  }
  walk(route)
  for (const name of Object.keys(route.headers ?? {})) {
    if (/authorization|cookie|token|secret|api[-_]?key|credential|password/i.test(name)) fail('MODEL_MAPPING_SECRET_CONFIG', '模型映射失败：渠道使用敏感请求头，不能写入临时配置；请改用凭据服务。')
  }
  if (route.baseURL) {
    let url
    try { url = new URL(route.baseURL) } catch { fail('MODEL_MAPPING_CONFIG', '模型映射失败：渠道地址无效。') }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || [...url.searchParams.keys()].some(k => /token|key|secret|credential|password|auth/i.test(k))) fail('MODEL_MAPPING_SECRET_CONFIG', '模型映射失败：渠道地址包含身份信息或不支持的协议。')
  }
}
async function runtimeApi(ctx) {
  const anchor = ctx.get('profileContext')?.installAnchor || process.env.DSH_INSTALL_DIR && path.join(process.env.DSH_INSTALL_DIR, 'package.json')
  if (!anchor || !path.isAbsolute(anchor)) fail('MODEL_MAPPING_RUNTIME', '模型映射失败：无法定位现役 DSH 安装。')
  const req = createRequire(anchor)
  return { boot: await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-app-boot')).href), anchor }
}
async function privateDirectory(dir) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const st = await fs.lstat(dir)
  if (!st.isDirectory() || st.isSymbolicLink() || process.getuid && st.uid !== process.getuid()) fail('MODEL_MAPPING_PERMISSIONS', '模型映射失败：私有运行目录属主不正确或不是普通目录。')
  await fs.chmod(dir, 0o700)
}

/** DSH rc.5: read live resolved fiber config; never parse or rewrite the Web patch.
 * `runtime` is a test seam {boot, anchor}; production locates the installed API.
 * Caller must await cleanup only AFTER the child exits (including spawn errors).
 */
export async function prepareModelMapping({ ctx, profile = 'headless', provider, model, reasoningEffort = '', runtimeDir, credentialsPath, runtime } = {}) {
  validateModelProfile(profile)
  if (!nonempty(provider) || !nonempty(model)) fail('MODEL_MAPPING_SELECTION', '模型映射失败：必须同时选择渠道和模型。')
  const llm = ctx?.get('llm')
  if (!llm || typeof llm.resolveModelInfo !== 'function' || typeof llm.listConfigurableProviders !== 'function') fail('MODEL_MAPPING_LLM', '模型映射失败：当前 profile 的模型服务不可用。')
  if (!llm.listProviders().some(p => p.id === provider)) fail('MODEL_MAPPING_PROVIDER', '模型映射失败：所选渠道未在 Web profile 注册。')
  let info
  try { info = await llm.resolveModelInfo(provider, model) } catch { fail('MODEL_MAPPING_MODEL', '模型映射失败：所选模型无法在当前渠道解析。') }
  if (!info || info.id !== model || info.provider !== provider) fail('MODEL_MAPPING_MODEL', '模型映射失败：模型解析结果与选择不一致。')
  if (reasoningEffort && !info.reasoning?.efforts?.some(e => e.id === reasoningEffort)) fail('MODEL_MAPPING_EFFORT', '模型映射失败：所选模型不支持此思考强度，请重新选择或使用模型默认。')
  const directory = llm.listConfigurableProviders().filter(p => p.provider === provider)
  if (directory.length !== 1) fail('MODEL_MAPPING_PROVIDER', '模型映射失败：渠道没有唯一的可读取配置。')
  const entries = [...(ctx.get('loader')?.entries() ?? [])]
  const found = entries.filter(e => e.options.id === directory[0].settingsNs && e.options.name === PI && !e.disabled)
  if (found.length !== 1 || directory[0].settingsPath?.join('/') !== `providers/${provider}`) fail('MODEL_MAPPING_ADAPTER', '模型映射失败：渠道适配器尚不支持安全投影。')
  const raw = found[0].fiber?.effectiveConfig?.providers
  const routes = raw && typeof raw.get === 'function' ? raw.get() : undefined
  if (!routes || !Object.hasOwn(routes, provider)) fail('MODEL_MAPPING_PROVIDER', '模型映射失败：渠道的当前生效配置不可用。')
  let route
  try { plain(routes[provider]); route = structuredClone(routes[provider]) } catch (e) { if (e instanceof ModelMappingError) throw e; fail('MODEL_MAPPING_CONFIG', '模型映射失败：渠道配置无法安全复制。') }
  if (Object.keys(route).some(k => !PROVIDER_FIELDS.has(k))) fail('MODEL_MAPPING_SCHEMA', '模型映射失败：渠道配置 schema 已变化，需要更新映射器。')
  const chosen = route.models?.find(m => m.id === model)
  if (route.models !== undefined && !chosen) fail('MODEL_MAPPING_MODEL', '模型映射失败：所选模型不在渠道当前配置中。')
  route.models = [chosen ?? { ...(route.modelOverrides?.[model] ?? {}), id: model }]
  delete route.modelOverrides
  const credentials = ctx.get('credentials')
  const ref = route.apiKeyEnv
  let hit
  if (!nonempty(ref) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) fail('MODEL_MAPPING_CREDENTIAL', '模型映射失败：渠道未提供可映射的凭据引用；不支持隐式认证。')
  try { hit = await credentials?.resolve(ref) } catch { fail('MODEL_MAPPING_CREDENTIAL', '模型映射失败：无法通过凭据服务解析所选渠道。') }
  if (!hit || !nonempty(hit.value) || hit.value !== hit.value.trim()) fail('MODEL_MAPPING_CREDENTIAL', '模型映射失败：所选渠道凭据缺失或无效。')
  assertNoSecrets(route, hit.value)
  if (!['file', 'env'].includes(hit.source)) fail('MODEL_MAPPING_CREDENTIAL_SOURCE', '模型映射失败：凭据来源无法安全传递给 headless，请保存到现有凭据文件。')
  if (hit.source === 'env' && process.env[ref] !== hit.value) fail('MODEL_MAPPING_CREDENTIAL_SOURCE', '模型映射失败：凭据不在子进程继承环境中，请保存到现有凭据文件。')
  const localEntry = entries.filter(e => e.options.name === LOCAL && !e.disabled)
  if (localEntry.length !== 1) fail('MODEL_MAPPING_CREDENTIAL_SOURCE', '模型映射失败：当前 profile 没有唯一的本地凭据服务。')
  const credentialConfig = localEntry[0].fiber?.effectiveConfig ?? credentials?.config
  const home = process.env.DSH_HOME || credentialConfig?.dshHome || (ctx.get('profileContext')?.dir && path.resolve(ctx.get('profileContext').dir, '../..'))
  if (!home || !path.isAbsolute(home)) fail('MODEL_MAPPING_RUNTIME', '模型映射失败：无法确定 DSH 数据目录。')
  const sourcePath = path.resolve(credentialConfig?.path || path.join(credentialConfig?.dshHome || home, '.credentials.yaml'))
  if (credentialsPath && path.resolve(credentialsPath) !== sourcePath) fail('MODEL_MAPPING_CREDENTIAL_SOURCE', '模型映射失败：凭据文件路径与当前服务不一致。')
  if (hit.source === 'file') {
    let st
    try { st = await fs.lstat(sourcePath); await fs.access(sourcePath, fs.constants.R_OK) } catch { fail('MODEL_MAPPING_CREDENTIAL_FILE', '模型映射失败：共享凭据文件不存在或服务账号不可读。') }
    if (!st.isFile() || st.isSymbolicLink() || process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077))) fail('MODEL_MAPPING_PERMISSIONS', '模型映射失败：凭据文件必须由服务账号持有且权限为 0600。')
  }
  const api = runtime ?? await runtimeApi(ctx)
  let loaded, target
  try { loaded = api.boot.loadProfile('dsh', profile, api.anchor, home); target = flatten(api.boot.composeEntries([...loaded.layers.map(l => l.patches), loaded.patches])) } catch { fail('MODEL_MAPPING_PROFILE', '模型映射失败：无法通过 DSH 原生接口加载目标 profile。') }
  if (!loaded.layers.some(l => l.packageName === '@deepseek-ai/dsh-headless')) fail('MODEL_MAPPING_PROFILE', '模型映射失败：目标 profile 未加载 headless bundle。')
  const targetPi = one(target, PI, 'MODEL_MAPPING_HEADLESS_PROVIDER')
  const targetCred = one(target, LOCAL, 'MODEL_MAPPING_HEADLESS_CREDENTIAL')
  const targetModel = one(target, MODEL, 'MODEL_MAPPING_HEADLESS_MODEL')
  if (targetPi.disabled || targetModel.disabled) fail('MODEL_MAPPING_HEADLESS_PROVIDER', '模型映射失败：目标 profile 的模型插件被禁用或动态控制。')
  if (targetCred.row.id !== 'credentials') fail('MODEL_MAPPING_HEADLESS_CREDENTIAL', '模型映射失败：目标凭据插件不是预期的 credentials entry。')
  const mappedProviders = { [provider]: route }
  const auxWarnings = []
  // Preserve auxiliary summarization route (e.g., compaction-basic.summarizationProvider)
  // because Cordis patch replaces `llm-pi-ai.config` wholesale instead of deep-merging.
  const compactionRow = target.find(item => !item.disabled && item.row.id === 'compaction-basic')?.row
  const auxProvider = compactionRow?.config?.summarizationProvider
  let auxModelInfo
  if (nonempty(auxProvider) && auxProvider !== provider) {
    if (!Object.hasOwn(routes, auxProvider)) auxWarnings.push(`辅助压缩渠道 ${auxProvider} 不在当前生效渠道中，已跳过投影`)
    else {
      try {
        plain(routes[auxProvider])
        const auxRoute = structuredClone(routes[auxProvider])
        const auxModel = compactionRow?.config?.summarizationModel
        if (nonempty(auxModel) && Array.isArray(auxRoute.models)) {
          const auxChosen = auxRoute.models.find(m => m.id === auxModel)
          if (!auxChosen) throw new Error('summarization model missing')
          auxRoute.models = [auxChosen]
          auxModelInfo = auxChosen
        } else auxModelInfo = auxRoute.models?.[0]
        delete auxRoute.modelOverrides
        const auxRef = auxRoute.apiKeyEnv
        if (!nonempty(auxRef) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(auxRef)) throw new Error('apiKeyEnv missing or invalid')
        const auxHit = await credentials?.resolve(auxRef)
        if (!auxHit || !nonempty(auxHit.value) || auxHit.value !== auxHit.value.trim()) throw new Error('credential unavailable')
        if (auxHit.source === 'env' && process.env[auxRef] !== auxHit.value) throw new Error('environment credential is not inherited')
        assertNoSecrets(auxRoute, auxHit.value)
        mappedProviders[auxProvider] = auxRoute
      } catch (error) {
        auxWarnings.push(`辅助压缩渠道 ${auxProvider} 投影失败（凭据或配置校验失败），主轮次继续`)
      }
    }
  }
  const mainWindow = Number(info.contextWindow ?? chosen?.contextWindow ?? route.models?.[0]?.contextWindow ?? route.defaultContextWindow)
  const auxWindow = Number(auxModelInfo?.contextWindow ?? mappedProviders[auxProvider]?.models?.[0]?.contextWindow ?? mappedProviders[auxProvider]?.defaultContextWindow)
  const compactionOverride = compactionRow && mappedProviders[auxProvider]
    ? resolveCompactionOverride(compactionRow.config, mainWindow, auxWindow) : undefined
  // Materialize the adapter default so resumed sessions do not retain an older explicit effort.
  const effectiveEffort = reasoningEffort || info.reasoning?.defaultEffort
  const selection = { provider, model, ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}) }
  const patches = [
    { id: targetPi.row.id, name: PI, config: { providers: mappedProviders } },
    { id: targetCred.row.id, name: LOCAL, disabled: false, config: { path: sourcePath, watch: false, ...(targetCred.row.config?.debounceMs === undefined ? {} : { debounceMs: targetCred.row.config.debounceMs }) } },
    { id: targetModel.row.id, name: MODEL, config: selection },
    ...(compactionOverride ? [{ id: compactionRow.id, name: compactionRow.name, config: { ...compactionRow.config, ...compactionOverride } }] : []),
  ]
  plain(patches)
  const dir = runtimeDir ?? path.join(home, 'tieba-duty', 'runtime', 'model-mapping')
  await privateDirectory(dir)
  const roundDir = await fs.mkdtemp(path.join(dir, 'round-'))
  const patchFile = path.join(roundDir, 'model.patch.json')
  try {
    await fs.chmod(roundDir, 0o700)
    const temp = path.join(roundDir, '.model.tmp')
    const file = await fs.open(temp, 'wx', 0o600)
    try { await file.writeFile(JSON.stringify(patches)); await file.sync() } finally { await file.close() }
    await fs.rename(temp, patchFile)
  } catch (e) { await fs.rm(roundDir, { recursive: true, force: true }); throw e }
  let cleaned = false
  return { patchFile, selection, auxWarnings, async cleanup() { if (!cleaned) { await fs.rm(roundDir, { recursive: true, force: true }); cleaned = true } } }
}
