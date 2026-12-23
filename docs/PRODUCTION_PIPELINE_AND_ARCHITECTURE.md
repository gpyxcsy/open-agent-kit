# Open Agent Kit（OAK）最新生产链路架构文档

> 更新日期：2026-12-23  
> 适用版本：`main`（VM135 `oak-prod` 4 容器 + 统一 `gateway:8000` + VM134 向量底座）

---

## 一、总体架构与组件分工

当前生产环境采用 **「门户安全网关 + 内部统一 API 网关 + 按功能拆分 4 容器 + 外置向量底座 + 渠道适配层」** 架构。核心能力全部收口到 Docker，渠道插件（QQ / 贴吧 / 飞书）仅负责消息收发与平台风控，不直接接触主数据库、向量库或提炼提示词。

```text
【外部入口层（主动发起方）】
  管理员浏览器 ──────▶ Caddy + Authelia (HTTPS / SSO) ──────────┐
  第三方 Agent / API ───────────────────────────────────────────┤
  QQ 端：NapCat → oak-dsh (aurabot) → oak-qq ───────────────────┼──▶ gateway (:8000)
  贴吧端：oak-tieba (dsh-tieba-dive) → oak-tieba-mem (:8075) ───┘    唯一 API 调度网关
  飞书端（`oak-feishu-mem` 已升级统一内核，维持原 systemd）→ memory-engine (:8074)
                                                                       │
                      ┌────────────────────────────────────────────────┼──────────────┐
                      ▼                                                ▼              ▼
           ┌────────────────────┐                        ┌──────────────────┐  ┌──────────────────┐
           │ admin-panel (:8080)│                        │ mcp-core         │  │ memory-engine    │
           │ 管理台 / 配置 / ACL │                        │ :8071 通用私有    │  │ (:8074 内网)     │
           │ 统一提炼 / 压缩中心 │                        │ :8072 公开只读    │  │ 通道 WAL / 召回   │
           └─────────┬──────────┘                        │ :8073 哲学专库    │  │ 压缩归档队列      │
                     │                                   └────────┬─────────┘  └────────┬─────────┘
                     │                                            │                     │
                     └────────────────────────────────────────────┴─────────────────────┘
                                                    │
                    ┌───────────────────────────────┴───────────────────────────────┐
                    ▼                                                               ▼
   【持久化数据与向量底座（被动方）】                                  【模型层（被动方）】
    · VM135 共享目录 /var/lib/open-agent-kit/philosophy                · https://vibeai.tech/v1
      - memory.sqlite（唯一长期记忆权威库，WAL）                         - 主对话：gpt-6.2-sol
      - config.sqlite（全局配置 / ACL / 统一压缩策略）                    - 压缩摘要：gpt-6.2-sol
      - parent_store.sqlite / philosophy_manifest.json（哲学专库）       - 记忆提炼：gpt-6.2-sol
      - archive/（冷归档 Markdown） / uploads/
    · VM134 向量底座（5 容器）：Milvus + BGE (Embedding/Rerank) + Mem0 + etcd + MinIO
```

### 1.1 四容器核心职责（VM135 `oak-prod`）

| 容器 | 端口（仅绑定 `127.0.0.1` 或内网） | 职责 | 内存上限 |
|---|---|---|---|
| **`oak-prod-gateway-1`** | `127.0.0.1:8000` | 唯一统一 API 调度网关：`/docs` OpenAPI 文档、Bearer `GATEWAY_API_TOKEN` 鉴权、伪造头剥离、`/mcp/public` 私密头强剥离、普通 API `1 MiB` / 上传 `128 MiB` 分级限流、多值 `Set-Cookie` 与外部 `Host` 保留、聚合 `/healthz` | `256 MiB` |
| **`oak-prod-admin-panel-1`** | `127.0.0.1:8080`（保留兼容端口） | 后台前端（`/`、`/channels`、`/memory-studio`、`/qq-admin`）、73 条管理 REST API、ACL 权限解析与临时提权、**统一记忆提炼 API `/api/internal/extract-memories`**、统一 DSH 压缩策略中心（挂载 8 份 patch 文件可写） | `640 MiB` |
| **`oak-prod-mcp-core-1`** | `127.0.0.1:8071-8073` | 单容器三端口 MCP 引擎：`:8071` 通用私有、`:8072` 公开只读（零记忆写入）、`:8073` 哲学专库 `philosophy_chunks_v1`（直连 VM134 Milvus/BGE/Mem0） | `512 MiB` |
| **`oak-prod-memory-engine-1`** | 内网 `:8074` | 独立通道记忆引擎：L0 WAL 事件采集（`/capture`）、语义召回（`/recall`）、近况快读（`/recent`）、压缩归档队列（`/compaction`）、定时提炼 | `384 MiB` |

> **说明**：便携单机版 [deploy/single-node/docker-compose.yml](../deploy/single-node/docker-compose.yml) 与生产叠加版 [deploy/vm2-dsh/docker-compose.prod.yml](../deploy/vm2-dsh/docker-compose.prod.yml) 复用同一份镜像构建文件；便携版不依赖外部 VM134，纯 SQLite 即可一键启动并持久化。

### 1.2 两层网关分工

| 层级 | 组件 | 负责什么 |
|---|---|---|
| **门户安全网关** | `Caddy` + `Authelia`（`:443` / `:9091`） | 面向「人」：HTTPS 加密、SSO 登录认证、Cookie 会话拦截、注入可信 `Remote-User`/`Remote-Groups` |
| **内部 API 调度网关** | `oak-prod-gateway-1`（`:8000`） | 面向「路由与程序」：接收 Caddy 及 `oak-qq` / `oak-tieba-mem` / 第三方 Agent 请求，校验令牌并按路径调度到 3 个后端容器 |

---

## 二、完整数据链路（谁是主动方、谁是被动方）

| 链路 | 主动方（发起请求） | 经由路径 | 被动方（处理并返回） |
|---|---|---|---|
| **1. 管理员访问后台 / 改配置** | 浏览器 | `Caddy + Authelia` → `gateway:8000` → `admin-panel:8080` | `admin-panel` 读写 `config.sqlite` 与 8 份 DSH YAML |
| **2. 语料 / 哲学文档上传** | 管理员浏览器 | `Caddy` → `gateway:8000`（放行 `128 MiB` + `300s`）→ `admin-panel:8080/api/philosophy/upload` | `admin-panel` 校验 multipart 并写入 `/data/uploads` |
| **3. QQ 实时对话与动态提示词** | NapCat → `aurabot` (`oak-dsh`) | 主动依次调用 `oak-qq` 的 `prompt` / `tool` / `reply` / `reply/items` 钩子 | `oak-qq` 动态拼装模式、反驳任务、召回记忆、发言人画像、群规，按 `level` 决定是否挂载工具 |
| **4. QQ 查书 / 查记忆 / 鉴权** | `oak-qq` | `gateway:8000/mcp/philosophy`、`gateway:8000/api/acl/*` | `mcp-core:8073`（联动 VM134 Milvus/BGE/Mem0）、`admin-panel:8080` |
| **5. 贴吧巡逻查书 / 读写记忆** | `oak-tieba` (`dsh-tieba-dive`) | `oak-tieba-mem:8075/mcp` → `gateway:8000/mcp/philosophy` | `mcp-core:8073`（强制锁定 `X-User-Id: tieba_forum`）→ VM134 |
| **6. 后台 AI 定时提炼记忆** | QQ 定时器 / 贴吧定时器 / 飞书定时器 | QQ 走 `gateway:8000/v1/memory/extract` → `admin-panel:/api/internal/extract-memories`；贴吧进程内直接调同一函数 | 共享内核 `UNIFIED_EXTRACT_SYSTEM` + `extract_memories_from_timeline()` 调上游 `vibeai.tech/v1` (`gpt-6.2-sol`)，输出 7 类记忆，失败不推进 `committed_seq` 游标 |
| **7. DSH 会话上下文压缩与归档** | DSH 自动触发（阈值 `25%`） | DSH v4 压缩引擎（`gpt-6.2-sol`，保留 `8%` 原文）→ `compaction/summary` 桥接 → 写入 `zone=context` | 下一轮对话自动预召回一小段并标记 `consumed` |
| **8. 后台控制通道 / 拉取模型列表** | `admin-panel`（管理员操作） | `/host-run/oak-qq/admin.sock`、`/host-run/oak-tieba-mem/admin.sock`（挂载 `/run:/host-run` 防 systemd 重启后 inode 失效） | 各通道执行 `overview` / `extract` / `list-models` / `save-model` / `save-settings` |
| **9. 每日记忆淘汰与冷归档** | `oak-maintenance.timer`（宿主机） | 直接执行 `python -m admin_panel.maintenance` | 按稳定度硬上限（默认 `30` 天）与淘汰阈值（`0.16`）晋升归档并清理低分记忆 |

---

## 三、QQ、贴吧、飞书统一与隔离矩阵

| 维度 | QQ (`oak-qq`) | 贴吧 (`oak-tieba-mem`) | 飞书 (`dsh-im`) |
|---|---|---|---|
| **网关 / 接入入口** | `http://127.0.0.1:8000` | `http://127.0.0.1:8000/mcp/philosophy` | `http://127.0.0.1:8074`（支持 `OAK_EXTRACT_URL` 走网关） |
| **记忆主库 & 向量底座** | 共用 `/var/lib/open-agent-kit/philosophy` + VM134 | 共用 | 仓库已对齐同一套底座 |
| **AI 提炼提示词 & 校验内核** | `UNIFIED_EXTRACT_SYSTEM`（经网关 HTTP） | `UNIFIED_EXTRACT_SYSTEM`（进程内调用） | `UNIFIED_EXTRACT_SYSTEM`（仓库已统一） |
| **DSH 压缩策略** | `config.sqlite` 统一管理（`25% / 8% / 4096 / gpt-6.2-sol`） | 同左 | 绑定 DSH 后一致 |
| **记忆作用域（防串库）** | 私聊 `3282484329` / 群 `group-<群号>` | `tieba_forum`（**严禁置顶 `deep=false`**） | 私聊 `feishu-<uid>` / 群 `group-feishu-<cid>` |
| **外部平台适配器** | NapCat + `aurabot` + `engine.mjs` | `dsh-tieba-dive` + `policy.js`（公平轮转、冷却跳过） | `dsh-im` + `im_memory_service.py` |

---

## 四、网关对外路由速查

| 对外路径（`http://127.0.0.1:8000`） | 鉴权 | 转发目标 | 体积上限 |
|---|---|---|---|
| `GET /healthz` | 免鉴权 | 聚合探测 `admin-panel` / `memory-engine` / `mcp-public` / `mcp-philosophy` | — |
| `GET /v1/status` | `Bearer GATEWAY_API_TOKEN` | 网关拓扑与路由快照 | — |
| `POST /v1/memory/extract` | `Bearer GATEWAY_API_TOKEN` | `admin-panel:8080/api/internal/extract-memories` | `1 MiB` |
| `POST /v1/memory/{capture,recall,recent,compaction,tool}` | `Bearer GATEWAY_API_TOKEN` | `memory-engine:8074/{op}` | `1 MiB` |
| `POST /mcp/private` | `Bearer GATEWAY_API_TOKEN`（透传 `X-User-Id`） | `mcp-core:8071/mcp` | `1 MiB` |
| `POST /mcp/philosophy` | `Bearer GATEWAY_API_TOKEN`（透传 `X-User-Id`） | `mcp-core:8073/mcp` | `1 MiB` |
| `POST /mcp/public` | 无需（强剥离所有私密/身份头） | `mcp-core:8072/mcp` | `1 MiB` |
| `POST /api/corpus/upload`、`/api/philosophy/upload`（含 `/admin` 前缀） | 透传后台鉴权 | `admin-panel:8080`（`300s` 超时） | **`128 MiB`** |
| `/`, `/channels`, `/memory-studio`, `/qq-admin`, `/api/*`, `/admin/*` | 透传 Caddy / 后台鉴权（保留 `Host` / 多值 `Set-Cookie` / 原始查询） | `admin-panel:8080` | `1 MiB` |

---

## 五、常用运维与验证命令

```bash
# 查看 4 个核心容器与 NapCat
sudo docker ps --format '{{.Names}} | {{.Status}} | {{.Ports}}'

# 查看网关与后端聚合健康状态
curl -s http://127.0.0.1:8000/healthz

# 查看统一记忆库各作用域条数（只读，核验隔离）
sudo python3 -c "import sqlite3; c=sqlite3.connect('file:/var/lib/open-agent-kit/philosophy/memory.sqlite?mode=ro',uri=True); print(c.execute('SELECT user_id,zone,COUNT(*) FROM memories GROUP BY user_id,zone ORDER BY user_id,zone').fetchall())"

# 查看 QQ 与贴吧近期真实提炼/检索日志
sudo journalctl -u oak-qq --since '2 hours ago' --no-pager | grep -E 'oak-ai-extract|oak-rag|oak-memory'
sudo journalctl -u oak-tieba-mem --since '2 hours ago' --no-pager

# 重启单个生产容器（宿主机执行）
sudo docker compose -p oak-prod \
  -f /opt/oak-prod-docker/deploy/vm2-dsh/docker-compose.prod.yml \
  --env-file /opt/oak-prod-docker/deploy/vm2-dsh/.env.prod \
  restart gateway admin-panel
```

### 安全边界提醒
- 生产密钥（`.env.prod`、`gateway.token`、`/etc/open-agent-kit/docker-secrets/vibeai.key`、`tieba-gateway.env`）均严控最小权限，绝不入库 Git。
- 网页端「重启服务」按钮因容器隔离已设为禁用（`OAK_SYSTEM_CONTROL_ENABLED=0`），防止将宿主机 `systemctl` / `docker.sock` 暴露给容器；如后续需要网页一键重启，应在宿主机侧另建白名单受限代理（如 `oak-control`）通过 Unix socket 仅允许重启固定服务列表。
- **2026-12-23 最新状态补充（Git `main`：`2b4ab93`）**：
  - **统一 Profile 化全量编排**：见 [deploy/compose/README.md](../deploy/compose/README.md) 与 [deploy/compose/docker-compose.yml](../deploy/compose/docker-compose.yml)（默认 5 核心容器，可选 `--profile vector/qq/tieba/portal`，不需 SSH 免密、无 Master 节点）。
  - **记忆质量、防重与压缩 AI 提炼闭环**：已升级 `bigram Jaccard >= 0.72` 近义 `NOOP` 去重；统一逐行状态机 `strip_compaction_template()`（剥离 `Intent and Constraints` / `Primary Request and Intent` / `Current State` / `Next Action` / `Next Steps`）；QQ / 贴吧 / 飞书三端 `compaction/summary` 均已统一走 AI 提炼（空提炼直接丢弃）；`memory_remember` 对 `tieba_forum` 拦截规则/额度复读；防滚雪球 **`0.95 × 相关性 + 0.05 × FSRS`** 排序与 `touch_min_score = 0.55`（现网 `mem_recall_min_score=0.38`、`mem_cooldown_hours=48`）；`/memory-studio` 支持时间排序并修复第 6 名及以后所有者切换。
  - **贴吧运行时稳定性与省卡**：新增 `tieba_user_notes` / `tieba_user_history` 吧友历史发言辨识；`@`/楼中楼关闭时 3 层跳过防空跑；手动「跳过冷却立即跑」+ `SESSION_LOCKED` 启动前一次性临时会话回退（不改 `sessions.json`）；`maxThreadAgeDays`（默认 `14` 天）防挖坟；单轮 `tieba_thread` 读帖预算与配置缓存；短冷却允许一轮多回；`client.js` 2×2 对称设置页与去重报错框。
  - **监控与云端飞书**：VM135 `oak-watchdog.service` 已更新监控 4 容器（`127.0.0.1:8000/healthz` + `docker` + `caddy` + `authelia`）；云端飞书（`103.121.92.31`）已同步升级统一提炼内核、近义防重、逐行模板剥离、压缩 AI 提炼与防滚雪球召回（维持原 systemd + 5 Docker 数据底座形态）。
