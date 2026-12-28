# @local/dsh-live-model-sync

通用 DSH 模型实时防死锁同步插件（零硬编码具体模型名，不修改 `.zstd` 原始会话日志）。

## 功能
1. **配置下线即切换**：在插件挂载、`agent/created` 与 `agent/pre-step` 时检查会话当前 `{ provider, model }` 是否仍在生效的 `ctx.llm` 目录中；若已被管理员移除或 provider 已下线，自动调用 `agent.model.select()` 切换到 `ctx.agentDefaultModel.currentSelection()`。
2. **上游 404 动态自愈**：监听 `agent/request-error`，若上游明确返回 `model_not_found` / `is not supported by any configured account` / `NO_ADAPTER` / `HTTP_404`，将失败路由短暂标为不可用并把该会话切换到最新默认模型（不触发死循环；下一轮请求直接走新模型）。
3. **有效非默认模型零干扰**：用户主动 `/model` 选择的任意仍有效可用模型不会被覆盖。
