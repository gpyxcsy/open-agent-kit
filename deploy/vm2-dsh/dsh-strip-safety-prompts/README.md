# @local/dsh-strip-safety-prompts

通过 DSH 的 `system-prompt/assemble` 钩子移除 DSH 内置的冗余安全提醒上下文与章节：
- `sandbox:policy`（文件沙箱策略提示词）
- `approval:policy`（审批策略提示词）
- `tool:web_search` / `tool:web_fetch`（外部不可信网页提醒）

同时保留 DSH 所有工具能力（文件读写、Shell、会话、插件、回退、删除等）正常可用；`aurabot` 和 `oak-qq` 业务层规则（如群聊防冒充、主人私聊专属规则）不受影响。
