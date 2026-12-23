# OAK 四容器分布式架构与数据链路指南

## 1. 四个容器职责总览（单入口网关调度）

仅 `gateway` 暴露宿主端口 `127.0.0.1:8000`，其余 3 个容器全部运行在内部 Docker bridge 网络 `oak-net` 中，互不暴露公网。

| 容器 | 内部端口 | 对外暴露 | 核心职责 |
|---|---|---|---|
| **`gateway`** (`oak_gateway/app.py`) | `:8000` | `127.0.0.1:8000` | **唯一对外入口**：OpenAPI 文档（`/docs`）、`GATEWAY_API_TOKEN` 鉴权、剥离伪造内部头与 `/mcp/public` 私密头、普通 API `1 MiB` / 上传 `128 MiB` 分级限流、保留外部 `Host` 与多值 `Set-Cookie`、聚合健康检查（`/healthz`）、路由调度 |
| **`admin-panel`** (`admin_panel/app.py`) | `:8080` | 否 | 管理台前端（`/`、`/channels`、`/memory-studio`）、配置库 `config.sqlite`、ACL、知识库管理、共享提炼接口 `/api/internal/extract-memories` |
| **`mcp-core`** (`run_mcp_core.py`) | `:8071` / `:8072` | 否 | 标准 **MCP 协议引擎**：`:8071` 私有（`memory_recall` / `memory_remember` / `smart_rag_query` / `distill_and_promote`），`:8072` 公开只读 |
| **`memory-engine`** (`im_memory_service.py`) | `:8074` | 否 | 独立通道记忆引擎：L0 WAL 事件采集（`/capture`）、记忆召回（`/recall`）、近况快读（`/recent`）、压缩归档（`/compaction`）、定时提炼 |

> **如何对接向量底座？** 保持 `MILVUS_URI` / `BGE_EMBEDDINGS_URL` / `MEM0_URL` 留空即可纯 SQLite 启动；填入 VM134（`deploy/vm1-data/docker-compose.yml`）地址后自动升级为 Milvus + BGE + Mem0 混合召回。

---

## 2. 网关路由表

| 对外路径 | 鉴权 | 调度目标 |
|---|---|---|
| `GET /healthz` | 免鉴权（仅返回 up/down） | 聚合探测 3 个后端 |
| `GET /v1/status` | `Bearer GATEWAY_API_TOKEN` | 返回网关拓扑与路由快照 |
| `POST /v1/memory/extract` | `Bearer GATEWAY_API_TOKEN` | `admin-panel:8080/api/internal/extract-memories` |
| `POST /v1/memory/{capture,recall,recent,compaction,tool}` | `Bearer GATEWAY_API_TOKEN` | `memory-engine:8074/{op}` |
| `POST /mcp/private` | `Bearer GATEWAY_API_TOKEN`（透传 `X-User-Id`） | `mcp-core:8071/mcp` |
| `POST /mcp/philosophy` | `Bearer GATEWAY_API_TOKEN`（生产叠加启用，透传 `X-User-Id`） | `mcp-core:8073/mcp` |
| `POST /mcp/public` | 无需（**强剥离**所有身份/鉴权头） | `mcp-core:8072/mcp` |
| `POST /api/corpus/upload`、`/api/philosophy/upload`（含 `/admin` 前缀） | 透传后台鉴权 | `admin-panel:8080`（`128 MiB` / `300s`） |
| `/`, `/channels`, `/memory-studio`, `/api/*`, `/admin/*` | 由 `admin-panel` 鉴权 | `admin-panel:8080/*` |

---

## 3. 数据链路与「谁是主动方 / 谁是被动方」

```text
外部前端 / 浏览器 / QQ插件 / 飞书dsh-im / 贴吧插件 / 第三方Agent
                         │
                         ▼ (主动发起 HTTP / MCP 请求)
               ┌──────────────────┐
               │  gateway (:8000) │  ← 主动调度后端；对外部是被动接收方
               └────────┬─────────┘
        ┌───────────────┼───────────────┐
        ▼               ▼               ▼
 ┌─────────────┐ ┌─────────────┐ ┌───────────────┐
 │ admin-panel │ │  mcp-core   │ │ memory-engine │
 │   (:8080)   │ │(:8071/:8072)│ │    (:8074)    │
 └──────┬──────┘ └──────┬──────┘ └───────┬───────┘
        └───────────────┴────────────────┘
                        │ (共享卷 kit_data:/data 或可选外部 Milvus/BGE/Mem0 + 上游 LLM API)
                        ▼
               存储层 & 推理模型 (被动方)
```

| 链路 | 主动方（发起请求） | 经由 | 被动方（处理并返回） |
|---|---|---|---|
| **1. 管理员看页面/改配置** | 浏览器 | `gateway` → `admin-panel` | `admin-panel` 读写 `config.sqlite` / YAML |
| **2. 聊天消息入库与召回** | QQ / 飞书 / 贴吧插件 | `gateway` → `memory-engine` | `memory-engine` 写 L0 WAL、查记忆返回上下文 |
| **3. AI 定时提炼记忆** | `memory-engine`（定时器）或 QQ（定时器） | `gateway`（或内网）→ `admin-panel:/api/internal/extract-memories` | `OpenAICompatModel` 调上游 LLM（`vibeai.tech/v1`）返回结构化 7 类 JSON |

*(注：生产 VM135 叠加编排见 [deploy/vm2-dsh/docker-compose.prod.yml](../vm2-dsh/docker-compose.prod.yml)，额外开启 `mcp-core:8073` 哲学专库、挂载 `/var/lib/open-agent-kit/philosophy` 与 `/run:/host-run` 双通道 socket。)*
| **4. Agent 查知识库 / 存记忆** | DSH / 第三方 Agent | `gateway:/mcp/private` 或 `/mcp/public` | `mcp-core` 查 Milvus/SQLite、返回证据或写入结果 |
| **5. 会话压缩归档** | DSH 插件监听 `compaction/summary` | `gateway:/v1/memory/compaction` | `memory-engine` 后台 worker 主动调 `distill_and_promote(zone=context)` 入库 |
| **6. 后台控制通道** | `admin-panel`（管理员点击） | Unix Socket (`admin.sock`) | 各通道服务执行 `overview`/`extract`/`list-models`/`save-model` |

**核心原则**：`gateway` 对外部是被动服务、对内部是主动转发器；**外部插件**（QQ/飞书/贴吧）永远是事件的主动上报方，不持有主库、不写提炼逻辑；**模型与向量库**永远是被动的计算/存储方。
