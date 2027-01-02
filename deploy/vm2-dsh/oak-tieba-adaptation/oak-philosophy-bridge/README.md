# 贴吧哲学与独立记忆连接

> **2027-01-02 最新更新**：上游代理 `oak-tieba-mem`（`:8075`）经 **`http://127.0.0.1:8000/mcp/philosophy`（`oak-prod-gateway-1`）** 访问哲学专库与 `tieba_forum` 长期记忆；定时 AI 提炼与 **`compaction/summary` 压缩归档** 统一复用 `mcp_hub.channel_memory` 的逐行状态机 `strip_compaction_template()`、`is_tieba_rule_or_ops_noise()` 与 `UNIFIED_EXTRACT_SYSTEM` + `extract_memories_from_timeline`（空提炼丢弃、`deep=False` 严禁置顶）；新增隔离表 `tieba_user_notes` 与只读工具 **`tieba_user_history`**；`memory_remember` / `distill_and_promote` 硬门禁拦截错误码与字数上限归因记忆（`a28a662`）；Web fallback 上限已对齐主楼 `1800` 字并在 `238009`/`230273` 时跳过 fallback（`702e028`）；`policy.md` / `persona.md` / `duty.md` 已加入红线：**禁止回复涉及文革时期“四人帮”的问题**。详见 [docs/PRODUCTION_PIPELINE_AND_ARCHITECTURE.md](../../../../docs/PRODUCTION_PIPELINE_AND_ARCHITECTURE.md)。

本包是 dsh-tieba-dive 的独立适配层。标准 MCP stdio 门面默认连接 `http://127.0.0.1:8075/mcp`，可用 `OAK_TIEBA_MCP_URL` 覆盖；启动不连接上游。仅暴露 ping、smart_rag_query、memory_recall、memory_remember、distill_and_promote，所有参数严格白名单，禁止 requested_user_id。上游专用代理负责固定 tieba_forum 身份及长期记忆隔离。

原开源插件负责账号、设置页、读帖、日报与贴吧发送实现。本包通过独立 systemPrompt.section（interpolate:false）、tools.guard 与 tools/result 事件提供政策，无需导入插件内部模块。

默认禁止全部公开发送。未来运维显式设置 OAK_TIEBA_ALLOW_SEND=1 后，三个回复工具合计每日最多10条、同帖累计最多3次、bars 白名单、350/300字及纯文本/无外链/无内网地址/无密钥校验生效。门禁读取 `$DSH_HOME/tieba-duty/config.json`，持久化到同目录 oak-guard-state.json。web/headless 共用文件独占锁，前置预留额度防并发超额；成功结果记账，明确未发送的失败释放预留，未知结果保留预留待人工对账。损坏状态、未清理的锁或无法定位 @ 目标均拒绝发送。

普通回复校验包括插件可能追加的 @ 昵称；图片被拒绝。@ 回复必须先调用 tieba_mentions，门禁从真实只读结果缓存确认 tid 和吧名。同帖上限跨日保留，每日总量按东八区零点重置。更低的 replyPerDay 仍然生效。

独立 Web 入口 https://portal.example.invalid/tieba-dsh/ ，统一 Authelia 管理员密码登录。Caddy 对 tieba 页面与插件 API 对称改写独立 Cookie 前缀，Path=/、Secure；本机仅需浏览器与已信任的网关 CA，无 SSH 隧道。

离线验证：在父目录运行 `python test_public_mcp.py` 和 `node --test test_policy.mjs`。无真实贴吧发送测试，发送开关维持关闭。
