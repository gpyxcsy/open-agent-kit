import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { homeDir } from './tieba.js'

const file = () => path.join(homeDir(), 'last-run.json')

// Persist only safe operational fields, never raw provider errors or prompt text.
export function publicRunError(code, timedOut = false) {
  if (timedOut) return '后台模型轮超时，未完成，请查看运行日志。'
  const messages = {
    NO_ADAPTER: '后台未注册所选模型渠道，请检查模型映射。',
    MISSING_CREDENTIAL: '所选模型缺少可用凭据，请在 DSH 模型设置中保存密钥。',
    MODEL_SWITCH_COMPACTION_FAILED: '切换模型时历史压缩失败，请查看模型可用性和运行日志。',
    CONTEXT_WINDOW_EXCEEDED: '固定会话上下文已超限，原会话映射已保留，请检查模型上下文容量与运行日志。',
    TIMEOUT: '模型服务连接或响应超时，本轮未完成。',
    RATE_LIMIT: '模型服务限流，本轮未完成。',
    SERVER: '模型上游服务异常，本轮未完成。',
    TRANSPORT: '无法连接所选模型服务（网络或连接超时），本轮未完成。',
    CLI_ARGUMENT: '后台启动参数不兼容，本轮未进入模型请求，请检查启动器版本。',
    SESSION_LOCKED: '该吧固定会话正被另一处（如贴吧 Web 页签）持有写锁，本轮已跳过该吧并保留原会话映射；关闭占用或重启贴吧服务即可释放。',
    ROUND_BUSY: '上一轮仍在运行或停止清理中，请等待完成。',
    SPAWN_FAILED: '无法启动后台进程，请检查 headless 配置。',
    MODEL_MAPPING_FAILED: '模型启动前校验失败，请检查渠道、模型和凭据。',
    INTERRUPTED: '后台轮次已中断，未完成。',
  }
  return messages[code] || '后台模型轮失败，请查看运行日志。'
}

export function readLastRun() {
  try { return JSON.parse(fs.readFileSync(file(), 'utf8')) } catch { return null }
}

export function writeLastRun(result) {
  const target = file()
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    fs.renameSync(tmp, target)
  } finally { try { fs.unlinkSync(tmp) } catch {} }
}
