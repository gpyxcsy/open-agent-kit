# OAK 与 QQ 插件分离

> **2026-12-23 更新提示（Git `main`：`2b4ab93`）**：`oak-qq.service` 现已统一经 **`http://127.0.0.1:8000`（`oak-prod-gateway-1`）** 访问哲学专库/记忆（`/mcp/philosophy`）、ACL 桥接（`/api/acl/*`）与统一记忆提炼（`/v1/memory/extract` → `UNIFIED_EXTRACT_SYSTEM`）；`compaction/summary` 现已改为先经逐行状态机 `stripCompactionTemplate()` 剥离模板（`Intent and Constraints` / `Primary Request and Intent` / `Current State` / `Next Action` / `Next Steps`），再统一走 `api.extractMemories` AI 提炼（空提炼不写入 `zone='context'`）；QQ 端仍严格隔离，不可读取贴吧 `tieba_forum` 记忆或 `tieba_user_notes`。`admin-panel` 容器通过 `/run:/host-run` 挂载访问 `/host-run/oak-qq/admin.sock`。详见 [PRODUCTION_PIPELINE_AND_ARCHITECTURE.md](PRODUCTION_PIPELINE_AND_ARCHITECTURE.md)。

OAK 的记忆、人物档案、提炼队列、模式状态、人设和历史归档由独立 `oak-qq.service` 管理。Aurabot 只加载约两百行的无持久化接口代码，负责转发已核验的消息、会话信息、命令和工具调用。

```mermaid
flowchart LR
  QQ --> NapCat --> Aurabot
  Aurabot <-->|本机 Unix socket| OAK[oak-qq.service]
  OAK --> MCP[OAK MCP / memory_recall / memory_remember]
  OAK --> Data[(独立私有数据目录)]
  OAK -->|受限后台 ask 请求| Aurabot
```

## 数据与权限

- 业务代码：`deploy/vm2-dsh/oak-qq/`，不再复制进 Aurabot 的模块目录。
- 运行数据：`/var/lib/open-agent-kit/oak-qq/`，属主 `oak-qq`、目录 `0700`，包含 `config.json`、`persona.md`、`state.json`、`extract_queue.sqlite` 及 `history/vault.sqlite`。
- OAK MCP 凭证：`/etc/open-agent-kit/oak-qq.env`，root `0600`，由 systemd 注入独立进程；不再写进 Aurabot 扩展设置。
- QQ 接口：Aurabot 的 `modules/oak-philosophy/` 仅有 `index.mjs` 和通用 `rpc.mjs`，无数据库、个人人设或 MCP 令牌。
- 原 `phil-maid` 人格 ID 与数据命名空间保留，只留下通用占位卡，完整人设在独立服务提供。原 `history-vault` 模块下线，兼容其四表结构的归档代码在独立服务运行，保留 MIT 来源声明。
- 本机套接字 `/run/oak-qq/bridge.sock` 为 `oak-qq:open-agent-kit`、`0660`；只允许一个连接。每次请求校验主人配置，工具执行再次核对聊天 ID、当前会话和权限。

这是一项代码、持久化和服务账户分离。QQ 插件作为收发端仍会处理本轮消息、返回给模型的记忆片段和人设文本；DSH 原有会话日志、QQ 原生聊天流水也继续存在。持有同等系统管理权限的进程仍可能绕过本机文件权限。若要求第三方代码完全接触不到模型上下文，需要把整个模型回合、QQ 出站和日志都迁出 Aurabot，属于更大的渠道替换。

## 保持的行为

常规前置召回最多 6 条、1400 估算 token；压缩后预召回最多 6 条、1600 估算 token；`/回忆` 深度召回最多 12 条、2400 估算 token。语义检索和置顶规则仍经 OAK MCP。群档案、群规和主人私聊继续隔离。

后台提炼与历史压缩通过受限 `ask` RPC 使用现有 Aurabot 后台模型，保留模型选择和用量统计；它只接受文本请求和有限输出预算。原文、日摘要、月印象和 `recall_history` 保持兼容，归档数据库移到 OAK 私有目录。

## 已有 VM-2 的迁移

先同步代码并执行测试，确认 Node 支持 `node:sqlite`。所有迁移命令在 VM-2 以 root 运行，备份含私有内容，禁止上传 Git。

```sh
useradd --system --no-create-home --shell /usr/sbin/nologin oak-qq
install -m 0644 deploy/vm2-dsh/systemd/oak-qq.service /etc/systemd/system/oak-qq.service
systemctl daemon-reload
python3 deploy/vm2-dsh/migrate_oak_qq.py --check
systemctl stop oak-dsh
python3 deploy/vm2-dsh/migrate_oak_qq.py --prepare
systemctl start oak-qq
python3 deploy/vm2-dsh/migrate_oak_qq.py --activate
systemctl enable oak-qq
systemctl start oak-dsh
```

`--prepare` 要求两个服务均停止，使用 SQLite backup API 复制包括已提交 WAL 的一致快照；保留旧源。`--activate` 在确认独立服务已启动、套接字权限及 `recall_history` 工具存在后才移出旧模块和数据，清理旧扩展设置，并安装接口。脚本自身不启动或停止服务。操作失败后先检查服务状态和私有迁移日志，避免让 QQ 长期停机。

验收应核对数据库表行数、提炼游标、状态和人设摘要一致，确认 `open-agent-kit` 用户不能读取新数据目录；再验证模块已连接、QQ 网关上线、群权限拒绝、回忆工具以及提示词组装。无需向真实 QQ 用户发送测试消息，也不要为了验收向个人记忆写入虚构事实。

## 管理台与提示词

在 OAK 主控制台或记忆观测台打开「QQ 与人设」（`/qq-admin`）。管理员可以编辑 QQ 人设正文、调整自动提炼和群省卡设置、查看待处理游标与群规则、按聊天提炼或查看历史。保存人设时校验版本，已连接的 QQ 适配器会接收更新。历史清除仅作用于该聊天的归档三层。记忆完整性检查分别显示活跃记录 ID 和保留原 ID 的冷归档快照。

QQ 回合由 Aurabot 按私聊或群聊选预设，并使用独立 OAK 的 `persona.md` 和本轮模式规则。DSH Web 的学者预设维护在 [学者预设](../dsh-bundle/open-agent-kit/presets/orthodox-marxist.patch.yml)。QQ 编辑器只修改 QQ 人设。

启用 Web 管理时，创建专用系统组 `oak-qq-admin`，把 [Admin drop-in](../deploy/vm2-dsh/systemd/oak-admin.qq.dropin.example) 安装为 `oak-admin.service.d/30-qq.conf`。在 `oak-qq.service.d/30-admin.conf` 的 `[Service]` 中配置 `SupplementaryGroups=oak-qq-admin` 和 `Environment=OAK_QQ_ADMIN_GID=<该组数字 GID>`，再重新加载 systemd 并重启两个服务。管理 socket 仅授予该组，DSH 单元不加入该组。通过门户使用现有管理员认证。

## 回滚

```sh
systemctl stop oak-dsh oak-qq
python3 deploy/vm2-dsh/migrate_oak_qq.py --rollback
systemctl disable oak-qq
systemctl start oak-dsh
```

原配置、模块和一致数据库副本保存在 root `0700` 的 `/var/lib/open-agent-kit/oak-qq-migration-backup/`。回滚恢复旧目录，独立服务新数据保留供人工核对。重新迁移前应处理已有 journal，避免跨版本混用快照。

## 验证

```sh
node --test tests/test_aurabot_philosophy_module.mjs tests/test_oak_qq_bridge.mjs tests/test_oak_qq_history.mjs
```

接口测试使用假 MCP 和合成聊天，覆盖独立文件读写、主人命令、群作用域、历史工具和图片引用保留。旧引擎测试覆盖提炼去重、WAL 重启、游标提交和压缩召回。
