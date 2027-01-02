# Open Agent Kit (OAK)

[![CI](https://github.com/gpyxcsy/open-agent-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/gpyxcsy/open-agent-kit/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Python 3.12+](https://img.shields.io/badge/Python-3.12%2B-3776AB.svg)](requirements.txt)

**企业级多端抗遗忘记忆底座、Parent-Child 混合知识检索与预模型权限控制平面（基于 DeepSeek Harness）。**

Open Agent Kit 将 **统一 API 调度网关（`:8000` OpenAPI / 分级限流 / 公开口强隔离）**、**统一三层抗遗忘记忆引擎（SQLite WAL 事件缓冲 → `UNIFIED_EXTRACT_SYSTEM` 7 类结构化提炼 + 近义 `bigram Jaccard` 防重 → 防滚雪球 `0.95/0.05` FSRS 召回 / Markdown 冷归档）**、**Parent-Child + Overlap 混合知识检索（Milvus HNSW + 原生 BM25 + RRF + BGE 精排）**、**Linux/POSIX 式预模型访问控制（`owner / group / other` + `rwx` + TTL `sudo` 临时提权）** 以及 **统一 DSH 会话压缩 v4 与归档闭环** 封装为 **Profile 化全量 Docker 基础设施**。任何外部渠道（**飞书 `@xmanrui/dsh-im`、QQ 适配器、贴吧 `dsh-tieba-dive`、DSH Web 或自研 Bot/Agent**）只需连接网关或共享接口即可即插即用。

> 📘 **面向使用者、管理员与初学者的完整文档**：
> - **[《最新生产 4 容器 + 统一网关链路架构》（docs/PRODUCTION_PIPELINE_AND_ARCHITECTURE.md）](docs/PRODUCTION_PIPELINE_AND_ARCHITECTURE.md)**（推荐先看：两层网关、4 容器分工、9 条主动/被动数据链路、QQ/贴吧/飞书统一矩阵）
> - **[《统一 Profile 化全量 Docker 编排》（deploy/compose/README.md）](deploy/compose/README.md)**（推荐部署：默认 5 核心容器 + `--profile vector/qq/tieba/portal`，免 SSH 免密、单机/跨机一套编排）
> - **[《Open Agent Kit 使用手册》（docs/USER_GUIDE.md）](docs/USER_GUIDE.md)**（控制台逐屏详解、记忆工作台时间排序、FSRS 调参、ACL 授权、多端接入与排障）
> - **[《工程交接手册》（docs/HANDOVER_MANUAL.md）](docs/HANDOVER_MANUAL.md)**（故障域、快照恢复与维护手册）

---

## 零、最新统一架构总览（2027-01-02 · 含 4 容器 + 统一网关）

当前仓库与 VM135 生产环境已完成从「分散 systemd + 多套分叉提炼」到「**统一 API 网关 + 统一提炼/防重/召回内核 + Profile 化 Docker 编排**」的升级：

| 核心能力 | 最新实现 | 关键文件 |
| :--- | :--- | :--- |
| **唯一 API 调度网关** | `oak-prod-gateway-1 (:8000)`：OpenAPI `/docs`、`GATEWAY_API_TOKEN` 鉴权、`/mcp/public` 强剥离私密头、普通 `1 MiB` / 上传 `128 MiB` 分级限流、保留外部 `Host` 与多值 `Set-Cookie` | [oak_gateway/app.py](oak_gateway/app.py) |
| **统一 Profile 化全量 Docker** | 一份 Compose 覆盖全部 14 个服务：默认 5 核心（`gateway`/`admin-panel`/`mcp-core`/`memory-engine`/`maintenance`），可选 `--profile vector/qq/tieba/portal` | [deploy/compose/docker-compose.yml](deploy/compose/docker-compose.yml) |
| **统一提炼与防重防污染** | QQ / 贴吧 / 飞书共用 `UNIFIED_EXTRACT_SYSTEM` + `extract_memories_from_timeline()`；**自动压缩摘要同样先剥模板再走 AI 提炼**（空提炼丢弃）；近义 **`bigram Jaccard >= 0.72`** `NOOP` 合并；逐行状态机剥离压缩模板；`memory_remember` 与 `distill_and_promote` 硬门禁拦截错误码/字数上限归因及规则复读 | [mcp_hub/channel_memory.py](mcp_hub/channel_memory.py)、[mcp_hub/mem0_adapter.py](mcp_hub/mem0_adapter.py) |
| **抗滚雪球召回 + 贴吧吧友记忆与护栏** | 排序 **`0.95 × 相关性 + 0.05 × FSRS 保留分`**；弱命中（`< 0.55`）不强化；置顶走 `resident_rows` 稳定带出；贴吧新增 `tieba_user_notes` + `tieba_user_history`、`maxThreadAgeDays` 防挖坟、Web fallback 上限对齐 `1800` 字（`238009`/`230273` 不再重试 fallback）、禁止向 `tieba_forum` 写入错误码/长度限制记忆、**禁止回复文革时期“四人帮”相关敏感话题** | [mcp_hub/rag_mem_service.py](mcp_hub/rag_mem_service.py)、[deploy/vm2-dsh/oak-tieba-adaptation/oak-philosophy-bridge/policy.md](deploy/vm2-dsh/oak-tieba-adaptation/oak-philosophy-bridge/policy.md) |
| **统一 DSH 压缩 v4、扩展与 v11 控制台** | `/channels` 一处配置同步 8 份 DSH YAML；`/memory-studio` 时间排序与所有者切换；控制台升级为 **v11 seamless mesh Live2D + 海洋极光 UI**；QQ 端完成 `pinned_rules` 影子表双向同步、去套话起手与非主人亲密请求温和拒绝；新增 `dsh-strip-safety-prompts` 并修复 `dsh-session-delete` 与 `dsh-assistant-rewind`（适配 DSH `0.2.2-rc.5`） | [admin_panel/channel_hub.py](admin_panel/channel_hub.py)、[admin_panel/static/assets/oak-stage.js](admin_panel/static/assets/oak-stage.js)、[deploy/vm2-dsh/oak-qq/engine.mjs](deploy/vm2-dsh/oak-qq/engine.mjs) |

---

## 一、生产双 VM 全景部署拓扑与端口矩阵（历史基线对照）

Open Agent Kit 在生产环境中采用 **算力/数据平面（VM-1）** 与 **应用/控制平面（VM-2）** 物理分离的架构：VM-1 集中运行向量数据库、本地 BGE 模型与 Mem0 引擎；VM-2 承载 DSH Web、渠道适配器、MCP 网关、控制平面与本地 SQLite 真值库 / ParentStore SSD 存储。

```mermaid
flowchart TB
  Users["终端用户 / 群聊 / 运维浏览器<br/>飞书私聊与外部群 · QQ 群/私聊 · HTTPS 管理员"]

  subgraph VM2["VM-2 应用与控制节点（systemd + Caddy HTTPS + Authelia SSO）"]
    direction TB
    Caddy["Caddy :443 (TLS)<br/>安全头清洗 · /auth · /dsh/ · /"] -->|forward_auth| Auth["Authelia :9091<br/>SSO / RBAC 角色门禁"]
    Caddy -->|主台 / · /memory-studio · /channels| Admin["oak-admin.service :8080<br/>FastAPI 控制平面 + Polkit 服务管理"]
    Caddy -->|工作台 /dsh/ · /aurabot/| DSH["oak-dsh.service :3080<br/>DSH Web + 预设隔离 X-Oak-Preset"]

    subgraph IM["渠道适配与记忆枢纽（二选一或独立隔离运行）"]
      direction LR
      Feishu["企业飞书版<br/>@xmanrui/dsh-im@5.12 (长连接)<br/>+ oak-im-memory 插件 + UI 卡片补丁"] <-->|:8074 HTTP 与 admin.sock| FeishuMem["oak-feishu-mem.service<br/>WAL 游标轮询 · 独立提炼 · 会话压缩同步"]
      QQ["哲学 QQ 版<br/>NapCat OneBot :3001 ↔ Aurabot"] <-->|Unix Socket RPC| OakQQ["oak-qq.service<br/>L0/L1/L2 日月摘要 · 群友画像 · /授权"]
    end

    DSH --> IM
    DSH -->|私有 :8071 / 公开只读 :8072 / 专库 :8073| MCP["MCP 服务端集群<br/>oak-mcp · oak-mcp-public · oak-mcp-philosophy"]
    FeishuMem <-->|直连 Service / MCP 工具路由| MCP
    Admin <-->|admin.sock / qq.sock| IM

    subgraph StateVM2["VM-2 本地持久化与真值存储（SSD）"]
      SQLite[("config.sqlite / memory.sqlite<br/>channel_memory.sqlite / parent_store.sqlite")]
      Archive[("archive/ Markdown 冷归档<br/>+ docs_uploads/ + manifest.json")]
    end

    MCP -->|Pre-Model POSIX ACL + Parent 回溯| SQLite
    MCP --> Archive
    Admin --> SQLite
    Maint["oak-maintenance.timer<br/>每日 03:15 UTC FSRS 淘汰与冷归档"] --> SQLite
  end

  subgraph VM1["VM-1 数据与模型节点（Docker Compose · 私网隔离）"]
    direction TB
    BGE["bge-server :8081<br/>bge-small-zh-v1.5 (512d) + bge-reranker-v2-m3"]
    Mem0["mem0-api :8082<br/>Mem0 HTTP (infer=false) + mem0-index.sqlite"]
    Milvus[("milvus-standalone :19530<br/>HNSW(IP) + 原生 BM25(jieba) + RRF")]
    Etcd[("etcd :2379")]
    MinIO[("minio :9000")]
    Mem0 --> BGE
    Mem0 --> Milvus
    Milvus --> Etcd
    Milvus --> MinIO
  end

  MCP -->|Embeddings & Rerank :8081| BGE
  MCP -->|Hybrid Search :19530| Milvus
  MCP -->|Long-Term Memory :8082| Mem0
  Admin -->|文档增量写入与探针 :19530 / :8081| Milvus
  Admin --> BGE
  FeishuMem -->|独立直连大模型推理提炼| LLM["外部 / 自建 OpenAI-Compat LLM"]

  Users -->|WebSocket 长连接 出站| Feishu
  Users -->|OneBot v11 WS| QQ
  Users -->|HTTPS :443| Caddy
```

### 1.1 节点端口、进程与权限边界总表

| 所在节点 | 监听端口 / 套接字 | systemd 单元 / 容器名 | 职责与安全边界 |
| :--- | :--- | :--- | :--- |
| **VM-2** | `:443` (HTTPS) | `caddy.service` | 强制清理客户端伪造身份头（`-X-User-Id`、`-Remote-Groups` 等），经 `forward_auth` 校验后分流 `/`、`/dsh/`、`/auth/` |
| **VM-2** | `127.0.0.1:9091` | `authelia.service` | 统一门户登录与角色组映射（`admins` / `reviewers` / `members`） |
| **VM-2** | `127.0.0.1:8080` | `oak-admin.service` | 三大 Web 控制台（`/`、`/memory-studio`、`/channels`）与全量管理 REST API，含 Polkit 免密重启白名单 |
| **VM-2** | `127.0.0.1:3080` | `oak-dsh.service` | DeepSeek Harness Web 宿主，加载预设 `--patch`、`@xmanrui/dsh-im` 与 `oak-im-memory` 插件 |
| **VM-2** | `127.0.0.1:8071` | `oak-mcp.service` | **私有全功能 MCP**：开放 `smart_rag_query`、`memory_recall/remember`、`distill_and_promote`、`run_retention_prune`、`runtime_switches` |
| **VM-2** | `127.0.0.1:8072` | `oak-mcp-public.service` | **公开只读 MCP**：`MCP_READ_ONLY=1` 并显式清空私有令牌与 Mem0 环境变量，仅暴露 `smart_rag_query`、`runtime_switches`、`ping` |
| **VM-2** | `127.0.0.1:8073` | `oak-mcp-philosophy.service` | **专库检索 MCP**（仅模式 B）：连接 `philosophy_chunks_v1`（阈值 `0.52`），`include_memory_in_rag=False` 强制记忆独立调用 |
| **VM-2** | `127.0.0.1:8074` + `admin.sock` | `oak-feishu-mem.service` | **企业 IM 记忆桥接与后台提炼器**：`/capture`、`/recall`、`/compaction`、`/extract`、`/tool` + 定时轮询 `group-history.sqlite` |
| **VM-2** | `/run/oak-qq/oak-qq.sock` | `oak-qq.service` | **独立 QQ 记忆引擎**（仅模式 B）：管理 `persona.md`、`L0/L1/L2` 日月摘要、`person_profiles` 与 `/授权` 提权 |
| **VM-2** | 定时触发 (`03:15 UTC`) | `oak-maintenance.timer` | 每日自动扫描活跃记忆 FSRS 保留分、晋升冷归档并清理过期低频条目 |
| **VM-1** | `DATA_BIND_IP:19530` | `milvus-standalone` (v2.5.15) | 向量与 BM25 混合检索引擎（`kb_docs_v1` / `philosophy_chunks_v1` / `mem0_longterm_v1`），内存上限 `1350 MiB` |
| **VM-1** | `DATA_BIND_IP:8081` | `bge-server` | 本地推理 HTTP 服务：`/v1/embeddings`（512d）+ `/v1/rerank`（`bge-reranker-v2-m3`），内存上限 `2900 MiB` |
| **VM-1** | `DATA_BIND_IP:8082` | `mem0-api` | Mem0 兼容 HTTP 接口（`infer=false`），内存上限 `320 MiB` |
| **VM-1** | Compose 内网 `:2379` / `:9000` | `etcd` / `minio` | Milvus 元数据与对象存储（仅容器内网可达，不暴露宿主端口），内存上限 `220 + 360 MiB` |

### 1.2 双模态独立部署架构（企业飞书运维版 vs 哲学 QQ 版）

Open Agent Kit 采用**「同一套底层内核，按环境变量与预设自动分流」**的双模式设计，互相完全物理隔离、互不覆盖：

| 维度 | 模式 A：企业运维 / 研发 + 飞书版（`deploy/enterprise-feishu/`） | 模式 B：哲学 / 社群 QQ 版（`deploy/vm2-dsh/`） |
| :--- | :--- | :--- |
| **文档集合与入库管道** | **`OAK_DOCS_COLLECTION=kb_docs_v1`**（`ingest_pipeline.py` `CHUNKING_REVISION=4`，支持同标题短段打包、代码围栏切片、`.docx/.pdf/.xlsx/.html/.md`、H1+H2 `parent_store.sqlite` 父块映射与在线增删改） | `OAK_DOCS_COLLECTION=philosophy_chunks_v1`（`philosophy_ingest.py` 专库去噪 + 2000 字父块） |
| **IM 接入与对话体验** | **`@xmanrui/dsh-im@5.12.0` + `im_memory_service.py` (:8074) + `patch_dsh_im_ui.py` v8**：支持飞书多机器人并发、Schema 2.0 无头 Markdown 卡片、原地替换思考卡零撤回提示、发送人实名解析、专属回复昵称、强制 `[E1]` 参考资料溯源 | `dsh-aurabot-qq` + 独立进程 `oak-qq.service`（Unix socket 强隔离 + L0/L1/L2 日月摘要 + 群友人物画像） |
| **Web 联网策略** | **允许联网查官方文档**（不挂 `no-web` 补丁，保留 `UnsetEnvironment` 防密钥泄露） | 强制离线（挂载 `oak-no-web` 禁网守卫，禁止 `web_search` / `web_fetch`） |
| **内置 Agent 预设** | **`ops-engineer`（运维排障与脚本）、`kb-assistant`（公开只读问答）、`code-architect`（读代码/Agent）、`se-partner`** | `orthodox-marxist`、`se-partner`、`sister`、`tieba-readonly` |
| **知识库更新与探针** | **`/api/corpus/docs` + `/api/corpus/upload` + `/api/corpus/sync` + `/api/corpus/probe`**（拖拽上传覆盖、目录增量同步剔除、弹窗实时检索探针） | `/api/philosophy/upload`（文献追加清洗入库） |

---

## 二、核心运行链路与数据流

### 2.1 飞书 / IM 端到端请求与记忆闭环

```mermaid
sequenceDiagram
  autonumber
  participant U as 飞书群友 / Owner
  participant DSH as dsh-im (v8 补丁) & DSH Agent
  participant Plug as oak-im-memory 插件
  participant Mem as oak-feishu-mem (:8074)
  participant ACL as MCP (:8071 / :8072) & SQLite
  participant Data as VM-1 (Milvus / BGE / Mem0)

  U->>DSH: @机器人 发送提问（或私聊）
  par 秒级回执 & 身份解析
    DSH-->>U: 发送轻量 Schema 2.0 思考卡「已收到，正在思考中…」
    DSH->>DSH: im.v1.message.get 解析 senderName (4.5s 超时 + 去重)
  end
  DSH->>Plug: 触发 agent/pre-step
  Plug->>Mem: POST /recall (channel, chatId, senderId, senderName)
  Mem->>ACL: 按 group-<id> / personal 召回 + speakerPrompt + 跨群工作记忆
  Mem-->>Plug: 返回隔离后的记忆上下文与昵称风格
  Plug-->>DSH: 注入前导上下文 notice
  DSH->>Plug: 调用 smart_rag_query (tools/execute 经 :8074/tool 路由)
  Plug->>Mem: POST /tool (45s 超时)
  Mem->>ACL: 构造固定 Principal 后执行 RAG 混合检索
  ACL->>Data: Dense + BM25 + RRF + BGE Rerank → ParentStore 展开父文
  Data-->>DSH: 返回 [E1]/[E2] 证据 + source_display
  DSH-->>U: updateMessageId 原地替换思考卡为完整 Markdown 卡片 + 参考资料
  DSH->>Plug: session/event 写入 /capture 与 /compaction
  Mem->>Mem: 定时巡检 WAL 游标 → 独立模型提炼 → SHA-256 去重写入 Mem0 & 冷归档
```

### 2.2 知识库 Parent-Child 入库与检索流水线

1. **多格式解析与清洗（[ingest_pipeline.py](pipelines/ingest_pipeline.py) / [philosophy_ingest.py](pipelines/philosophy_ingest.py)）**：
   - `.md/.markdown` 保留原层级；`.docx` 抽取 OOXML 标题与表格；`.xlsx` 按 Sheet 还原 Markdown 表格；`.html` 剥离脚本样式；`.py/.ts/.sh/.yml/.sql/.json` 等代码自动加同语言围栏；
   - `.pdf` 通过 `pypdf` 提取文本层后，自动过滤扫描空页（有效字母数字 `<12`）、`(cid:...)` 乱码页、常见生成器水印与页脚，识别印刷页码并重排断行段落。
2. **同节打包 & H1+H2 父子构建（`CHUNKING_REVISION = 4`）**：
   - 同标题下的相邻短段落自动合并至 `360–400` BGE tokens；长代码与超长表格切分时自动重复语言围栏与表头；
   - 按 **H1 + H2 标题边界** 聚合成 `1800–2400` 字完整父块存入 VM-2 `parent_store.sqlite`（`parents` + `chunks` 映射表），子切片向量与 BM25 文本存入 VM-1 Milvus。
3. **混合检索 + 缓存 + 防退化阈值**：
   - 查询先经 `ContextManager`（L1 `kb_epoch` 缓存 + 话题漂移 / 工作集重叠度 `0.27` 判断）决定是否触发新检索；
   - 命中时在 Milvus 执行 `bge-small-zh-v1.5` Dense(HNSW/IP) + 原生 BM25(`jieba` + 连字符编号十六进制别名) + `RRFRanker(k=60)`，送入 `bge-reranker-v2-m3` 精排后按企业门槛（`0.35`）/ 专库门槛（`0.52`）过滤，再从 SSD `parent_store.sqlite` 还原完整父文章节返回。

---

## 三、核心技术特性详解

### 1. 企业飞书深度增强与 DSH-IM 记忆插件（`deploy/enterprise-feishu/`）
- **多机器人并发 & 外部群安全隔离**（[workspaces.json](deploy/enterprise-feishu/setup_feishu_vm2.sh)）：支持同一 DSH 实例同时托管多个飞书机器人（如内部组织 Bot + 对外协作 Bot），按 `group-oc_xxx` 物理隔离群记忆与会话状态；非 owner 群成员仅放行基础安全斜杠命令，高危工作区工具由 `commandPermissionOverrides` 与 Pre-Model ACL 双重把关。
- **零撤回丝滑交互卡片（`patch_dsh_im_ui.py` v8）**：
  - 仅开启回答模式（隐藏内部 `thinking / tools / narration` 过程刷屏）时，收到 `@` 后毫秒级弹出轻量灰字提示卡「已收到，正在思考中…」，模型查库完毕后**通过 `updateMessageId` 原地替换为正式 Schema 2.0 Markdown 回答卡片**，群里不产生任何「撤回了一条消息」的冗余系统提示；
  - 自动把回答末尾 `参考资料` 拆入 `<hr>` 分割线后的灰字参考区；支持发送人姓名解析（`im.v1.message.get` + 4.5s 超时防首包漏名 + 并发去重）与群聊会话自动命名。
- **专属回复昵称 & 全局中文别名（`oak-im-memory` + `/api/aliases`）**：
  - [im-memory.js](dsh-bundle/open-agent-kit/im-memory.js) 从 `<dsh_im_source>` 提取发言人 `senderId`/`senderName`，注入当前发言人专属称呼与语气备注（`speakerPrompt`）；
  - 控制台新增 `/api/aliases`，把用户档案中登记的个人（`ou_xxx`）与群聊（`group-oc_xxx`）中文名同步映射至主控制台记忆 Vault、记忆正文与 `/channels` 队列列表，彻底告别纯 `oc_xxx / ou_xxx` 随机串阅读障碍。
- **标准 MCP 输出包装 & 稳健超时**：[im_memory_service.py](deploy/enterprise-feishu/im_memory_service.py) 为 `/tool` 接口补齐 `{ content, structuredContent }` 规范返回，并将 `smart_rag_query` 客户端超时放宽至 `45s`（服务端 HTTP Socket `60s`），确保 BGE Rerank 长检索稳定零误报。

### 2. 三层抗遗忘记忆引擎与 FSRS 动力学（[channel_memory.py](mcp_hub/channel_memory.py)）
- **L1 · WAL 事件缓冲与静默跳游标**：聊天记录先增量同步/捕获进 `channel_memory.sqlite`，自动脱敏明文密钥与提示词注入载荷；纯表情、寒暄与斜杠命令不触发模型，直接推进游标省 Token。
- **L2 · 独立提炼模型与指纹去重**：由 `oak-feishu-mem` 独立进程通过 `OpenAICompatModel`（支持 `/channels` 页面热配置端点、模型、密钥与 `200–32768` 输出 `maxTokens` 上限）定时巡检提取；写入前执行 SHA-256 归一化去重与 Mem0 语义合并（`ADD / UPDATE / NOOP / DELETE`）。
- **L3 · 全局可调 FSRS 半衰期衰减 + 冷归档**：
  - 11 项策略参数支持在 `/memory-studio` **热更新**（普通/深度记忆半衰期 `1–365` 天、淘汰阈值分、常驻唤醒线、召回最低相关性、强化倍增系数、防刷屏冷却期、作用域容量上限、召回 Token 预算、写入超限自动淘汰），内置 **均衡科研 / 敏捷排障 / 高频降噪 / 长期沉淀** 4 套一键模板；
  - 支持单条/整区/跨页批量 **主动晋升写入 Markdown 冷归档（`/api/memory/archive-now`）** 与灾难重建，且通过 `/api/memory/integrity` 校验活跃库与冷归档一致性。

### 3. Parent-Child 混合检索与企业文档生命周期（[ingest_pipeline.py](pipelines/ingest_pipeline.py) / [milvus_backend.py](mcp_hub/milvus_backend.py)）
- **多格式原生清洗 + 同节智能打包 + H1/H2 父块还原（`CHUNKING_REVISION = 4`）**：
  - 解析 `.md / .docx / .pdf / .xlsx / .html` 与 `.py / .ts / .sh / .yml / .sql / .json` 等代码配置，代码块自动加围栏、表格保留表头防碎裂；数字版 PDF 自动跳过扫描空页与 `(cid:...)` 乱码页、过滤常见水印页脚、识别印刷页码并把硬换行重排为完整段落（纯图片扫描件可先用 MinerU/Docling 转 Markdown 再入库）；
  - 相邻同标题短段落自动合并打包至 `360–400` BGE tokens（将碎片率压低 55%+），并按 **H1 + H2 章节边界**聚合成 `1800–2400` 字完整父块写入 `parent_store.sqlite`；检索命中任意子切片时自动回溯完整父文返回给大模型，彻底消除断章取义。
- **Dense + BM25 + RRF + BGE 精排**：`BAAI/bge-small-zh-v1.5`（512 维 HNSW/IP）+ Milvus 原生 BM25（`jieba` 分词 + 带连字符编号十六进制别名）+ `RRFRanker(k=60)` + `BAAI/bge-reranker-v2-m3` HTTP 精排（企业检索默认置信门槛 `OAK_DOCS_CONFIDENCE=0.35`，避免宽泛架构/产品线问答误退化为通用推理）。
- **强制引用溯源**：所有企业预设要求引用知识库时在句末标注 `[E1]`、`[E2]`，回答末尾单列「参考资料」清单；若未命中任何库文档且开启 `allow_base_model`，则在开头明确声明 `【通用推理】`。

### 4. Linux/POSIX 式预模型访问控制（Pre-Model ACL + TTL `sudo`）
- **模型运行前硬鉴权**（[config_store.py](admin_panel/config_store.py) / [mcp_server.py](mcp_hub/mcp_server.py) / [rag_mem_service.py](mcp_hub/rag_mem_service.py)）：在请求进入大模型前解析 **`owner / group / other`** 与 **`rwx`** 位掩码，群与私聊严格按 `group-<id>` / `personal` 隔离，绝不串读他人或所属人私聊记忆。
- **兼容模式 & 全局严格模式热切换**：可在 `/channels#acl-board` 一键切换 `OAK_STRICT_ACL`（内置防锁死校验，至少存在 1 个 `owner` 才允许开启）及授予 `1–10080` 分钟临时 `sudo` 提权租约。
- **QQ 端对话内提权与记忆命令**：独立 QQ 适配器支持 **`/授权`、`/撤权`、`/查权`、`/记住`、`/回忆`、`/提炼`** 及 `L0/L1/L2` 日/月摘要 Vault。

### 5. 三大 Web 控制平面（`:8080`）
- **`/` 主控制台**（[index.html](admin_panel/static/index.html)）：
  - **知识库文档管理（置顶首页核心）**：4 段式 Parent-Child 实时架构看板（子切片数 / 完整父文数 / 集合 / `KB_EPOCH`）、拖拽式单文件增量入库/覆盖、服务器目录增量同步、文档筛选分页删除与 **弹窗 RAG 实时检索探针**；
  - **记忆与冷归档（Memory Vault）**：四层记忆闭环说明、所有者中文别名标签、按身份与分区检索治理、右侧等高冷归档面板与一键晋升工具；
  - **运行配置 · 快速指引 · 用户档案与特定回复昵称**：实时切换默认预设/检索模式、维护飞书成员与群别名档案。
- **`/channels` 多端接入与记忆枢纽**（[channels.html](admin_panel/static/channels.html)）：
  - **通道记忆实时游标与一键归档**：展示每条会话的 **`游标 / 最新序号`、`待处理数`、`已入库记忆数`、`最近消息/提炼时间`**，支持打开 **「实时监测游标（每 5 秒刷新）」**，以及每行一键 **`立即提炼` / `立即归档` / `重提`**；
  - **提炼模型热配置（`200–32768` maxTokens）**、**统一会话压缩滑块（`45% / 8%`）**、**全部预设搜索弹窗与在线编辑**、**POSIX ACL 权限台**、以及 **Polkit 免密一键重启 systemd 核心服务**。
- **`/memory-studio` 记忆科学观测台**（[memory_studio.html](admin_panel/static/memory_studio.html)）：
  - 全局 11 项 FSRS 参数调优 + 4 套场景模板、120 天遗忘衰减曲线与 What-If 沙盒、只读五重混合召回探针、跨页全选批量操作与 JSON 快照导出。

---

## 四、检索精度与压缩效果实测

| 场景 | 优化前 | 优化后（Parent-Child + `CHUNKING_REVISION=4`） |
| --- | --- | --- |
| **哲学典籍 262 本全库（12 道核心题）** | 约 40.4 万碎片，命中 10/12（83.3%），均长 345.7 字 | **350,287 子卡 / 61,219 父块，命中 12/12（100.0%），均长 1,775 字（5.1x）** |
| **企业运维知识库（220+ 份文档 / 含源码与工单手册）** | 21,794 个过度碎裂子块，缺少 H1/H2 父块展开 | **9,142 子切片 / 2,306 完整父文，精确命中率大幅提升且完整保留表格与配置段** |

---

## 五、目录结构与核心模块导航

```text
open-agent-kit/
├── oak_gateway/           # :8000 统一 API 调度网关 (OpenAPI /docs、鉴权、头剥离、1 MiB/128 MiB 分级限流)
├── admin_panel/           # :8080 控制平面 (FastAPI + /, /memory-studio, /channels + /api/internal/extract-memories + 统一 DSH 压缩设置)
├── mcp_hub/               # MCP 服务端 (:8071/:8072/:8073)、统一提炼内核 (UNIFIED_EXTRACT_SYSTEM)、FSRS 引擎、Milvus+ParentStore 混合检索
├── gateways/              # 通用多端网关 (DSHRunner, FeishuBridge, TiebaBridge, worker.py)
├── pipelines/             # Parent-Child 专库清洗 + 企业文档/源码/表格生命周期入库管道
├── dsh-bundle/            # DSH 插件包 (oak-im-memory, oak-no-web, 企业运维/架构/公开问答预设补丁)
├── deploy/
│   ├── compose/           # 【最新推荐】统一 Profile 化全量 Docker Compose（默认 core 5 容器，可选 vector/qq/tieba/portal）
│   ├── single-node/       # 4 容器分布式 Docker 一键便携编排 (gateway / admin-panel / mcp-core / memory-engine) + ARCHITECTURE.md
│   ├── vm1-data/          # VM-1 数据节点 (Milvus / etcd / MinIO / BGE Embeddings & Reranker / Mem0)
│   ├── vm2-dsh/           # VM-2 应用节点 (docker-compose.prod.yml 生产 4 容器编排、oak-qq、贴吧适配、Caddy/Authelia)
│   └── enterprise-feishu/ # VM-2 企业飞书运维版 (dsh-im 5.12 + 统一提炼版 im_memory_service + patch_dsh_im_ui v8)
├── docs/                  # 完整手册、最新生产链路、架构与交接文档
└── tests/                 # Python + Node 全套回归测试（网关、统一提炼、压缩 v4、ACL、飞书、QQ、贴吧）
```

| 文档 | 适用对象 | 说明 |
| --- | --- | --- |
| **[《最新生产链路与架构》PRODUCTION_PIPELINE_AND_ARCHITECTURE.md](docs/PRODUCTION_PIPELINE_AND_ARCHITECTURE.md)** | 新手 / 运维 / 汇报 | **最新总览**：4 容器分工、两层网关、9 条数据链路（主动/被动方）、QQ/贴吧/飞书统一矩阵 |
| **[《统一 Profile 化 Docker》deploy/compose/README.md](deploy/compose/README.md)** | 学习 / 新机一键部署 | **最新编排**：默认 5 核心 + `--profile vector/qq/tieba/portal`，单机/跨机一套文件 |
| **[《4 容器分布式架构》deploy/single-node/ARCHITECTURE.md](deploy/single-node/ARCHITECTURE.md)** | 学习 / 便携部署 | 单机一键 `docker compose up -d` 的 4 容器拓扑与数据持久化 |
| **[《使用手册》USER_GUIDE.md](docs/USER_GUIDE.md)** | 管理员 / 日常使用者 / 开发者 | 三大控制台操作、FSRS 调参、ACL 授权、多端接入全流程 |
| [工程交接手册 HANDOVER_MANUAL.md](docs/HANDOVER_MANUAL.md) | 运维 / 接手工程师 | 生产双 VM 拓扑、端口、服务启停、故障排查 |
| [实现与数据边界 ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架构 / 安全审计 | 安全信任边界、隔离原理与数据流向 |
| [详细部署与技术架构指南 DEPLOYMENT_AND_TECH_GUIDE.md](docs/DEPLOYMENT_AND_TECH_GUIDE.md) | 部署工程师 | VM-1 / VM-2 / Caddy / Authelia 从零安装说明 |
| [独立通道隔离部署 OAK_QQ_ISOLATION.md](docs/OAK_QQ_ISOLATION.md) | 渠道插件开发者 | Unix socket RPC 边界与 `oak-qq.service` 最小权限配置 |
| [机器人与语料运维指南 PHILOSOPHY_BOT_GUIDE.md](docs/PHILOSOPHY_BOT_GUIDE.md) | 语料/Bot 运维 | 专库入库规范、DSH 预设与历史归档 |

---

## 六、关键环境变量速查

| 变量名 | 默认值 / 示例 | 作用说明 |
| :--- | :--- | :--- |
| `OAK_DATA_DIR` | `/var/lib/open-agent-kit/enterprise` | 本地状态目录（`config.sqlite`、`memory.sqlite`、`parent_store.sqlite`、`archive/` 等） |
| `OAK_DOCS_COLLECTION` | `kb_docs_v1` / `philosophy_chunks_v1` | 文档向量集合名；设为 `philosophy_chunks_v1` 自动启用哲学专库模式 |
| `OAK_DOCS_CONFIDENCE` / `OAK_PHILOSOPHY_CONFIDENCE` | `0.35` / `0.52` | 企业检索与哲学专库检索 BGE 重排置信度门槛 |
| `OAK_ALLOW_INTERNAL_IPS` | `0`（企业内网运维置 `1`） | 控制 `security.py` 是否允许记忆/归档保留内网 IP（API Key / 密码仍强制脱敏） |
| `OAK_STRICT_ACL` | `0`（也可在 `/channels` 热切） | 是否开启全局严格 POSIX ACL 模式（开启前须至少登记 1 个 `owner`） |
| `OAK_IM_OWNERS` / `OAK_FEISHU_OWNERS` | 逗号分隔 `ou_xxx` 或 `feishu:ou_xxx` | 渠道 Owner 列表，决定私聊归属、跨群工作记忆召回与指令权限 |
| `OAK_WORK_CUES` | 逗号分隔自定义业务词（选填） | 扩展跨群工作记忆抽提的领域关键词信号 |
| `OAK_CORPUS_SYNC_ROOT` | `/opt/company-repos` | 控制 `/` 主控制台「服务器项目目录增量同步」允许访问的根目录边界 |
| `OAK_IM_POLL_INTERVAL_SEC` | `1800` | `oak-feishu-mem` 后台轮询 `group-history.sqlite` 与触发 AI 提炼的周期（秒） |

---

## 七、快速开始 / Quick Start

### 方式 A：单机本地源码运行（零外部依赖体验完整功能，Python 3.12+）

```sh
git clone https://github.com/gpyxcsy/open-agent-kit.git
cd open-agent-kit

python -m venv .venv
. .venv/bin/activate        # Windows PowerShell: .\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt

export OAK_DATA_DIR="$PWD/data"
export MCP_TRUSTED_USER_ID=local-user
export ADMIN_DEV_MODE=1     # 仅限本地回环调试，生产环境禁止开启

# 分别启动私有 MCP、公开只读 MCP 与 Web 控制平面
uvicorn mcp_hub.mcp_server:create_app --factory --host 127.0.0.1 --port 8071
MCP_READ_ONLY=1 uvicorn mcp_hub.mcp_server:create_app --factory --host 127.0.0.1 --port 8072
uvicorn admin_panel.app:create_app --factory --host 127.0.0.1 --port 8080
```

浏览器打开 `http://127.0.0.1:8080` 即可进入主控制台，顶部导航可直达 `/memory-studio`（记忆科学观测台）与 `/channels`（多端接入与权限中心）。

### 方式 B：统一 Profile 化 Docker Compose 一键启动（推荐）

```sh
cd deploy/compose
cp .env.example .env        # 填入 4 个随机 token（GATEWAY_API_TOKEN / ADMIN_TOKEN / MCP_HTTP_TOKEN / OAK_IM_MEM_TOKEN）

# 1. 最简核心 SQLite 版（5 个自研容器，仅暴露 127.0.0.1:8000）
docker compose up -d --build --wait
# 2. 打开 http://127.0.0.1:8000/docs 查看网关 OpenAPI；/healthz 查看全部后端健康；
#    管理后台访问 http://127.0.0.1:8000/（需用 ADMIN_TOKEN / 登录态鉴权）

# 3. 单机全量版（含向量底座 / QQ / 贴吧 / Portal）
#    先按 deploy/compose/README.md 准备向量地址、BGE 模型、OAK_QQ_OWNER、Caddyfile 与 Authelia 配置
docker compose --profile vector --profile qq --profile tieba --profile portal up -d --build --wait
```

> 仍保留旧便携 4 容器版 [deploy/single-node/docker-compose.yml](deploy/single-node/docker-compose.yml) 与 VM135 生产叠加编排 [deploy/vm2-dsh/docker-compose.prod.yml](deploy/vm2-dsh/docker-compose.prod.yml)。

### 方式 C：外部 Bot / IM 一键接入记忆引擎

```python
from mcp_hub.channel_memory import ChannelMemoryEngine, OpenAICompatModel

ask = OpenAICompatModel.from_env()  # 读取 OAK_CHANNEL_MODEL_URL / ID / KEY_FILE
engine = ChannelMemoryEngine("channel_memory.sqlite", oak_service, ask=ask)

# 1) 对话前按作用域安全召回（受 principal_acl 预模型门禁保护）
ctx = engine.recall_context("feishu", user_id, query_text)

# 2) 对话后写入 WAL 缓冲（自动脱敏 + 闲聊零成本跳游标 + 后台定时提炼）
engine.capture(
    "feishu", user_id, kind="private", user_id=user_id,
    speaker=user_id, owner=True, is_bot=False, text=user_text,
)
```

### 方式 D：生产双 VM 部署剧本

本仓库已剔除所有私有密钥（`.env` / `.key`）、数据库（`.sqlite*`）及受版权约束的原始语料。部署全新生产环境只需：
1. 在数据节点（VM-1）运行 `deploy/vm1-data/` Compose 编排并启动 Milvus + BGE Embeddings/Reranker + Mem0；
2. 根据用途选择应用节点（VM-2）部署剧本：
   - **企业飞书运维/研发版**：执行 [setup_feishu_vm2.sh](deploy/enterprise-feishu/setup_feishu_vm2.sh)，按 [enterprise-feishu/.env.example](deploy/enterprise-feishu/.env.example) 配置环境，对 `@xmanrui/dsh-im` 应用 [patch_dsh_im_ui.py](deploy/enterprise-feishu/patch_dsh_im_ui.py)，启用 `oak-mcp oak-mcp-public oak-feishu-mem oak-admin oak-dsh oak-maintenance.timer`，并在 DSH Web 扫码/配对飞书机器人；
   - **哲学 / QQ 隔离版**：执行 [setup_vm2.sh](deploy/vm2-dsh/setup_vm2.sh)（升级执行 [upgrade_vm2.sh](deploy/vm2-dsh/upgrade_vm2.sh)），参考 `deploy/vm2-dsh/*.env.example` 配置并启用 `oak-qq` / `oak-mcp-philosophy`。
3. 通过主控制台 `/` 拖拽上传自有文档或执行目录增量同步（支持增量重建 `parent_store.sqlite` 与 Milvus 索引）。

---

## 八、全量自动化测试 / Test Suite

```sh
# 1. Python 全量回归（含网关、统一提炼、统一压缩 UI、文档/PDF 清洗、FSRS、混合检索、ACL/RBAC、飞书、贴吧）
python -m unittest discover -s tests -p 'test_*.py'

# 2. Node DSH/IM 插件、独立 QQ 通道、长文分片与三层历史归档测试
node --test tests/test_aurabot_philosophy_module.mjs tests/test_oak_qq_bridge.mjs tests/test_oak_qq_history.mjs tests/test_qq_long_message.mjs tests/test_feishu_memory_plugin.mjs
```

---

## 九、学习路线（零基础快速上手）

1. **先看全景图**：读 [docs/PRODUCTION_PIPELINE_AND_ARCHITECTURE.md](docs/PRODUCTION_PIPELINE_AND_ARCHITECTURE.md)，弄清 **4 个核心容器、两层网关（Caddy 登录 vs `:8000` 调度）** 以及每条链路谁主动、谁被动。
2. **跑通最小体验**：用 `deploy/single-node/docker-compose.yml` 一键拉起，打开 `http://127.0.0.1:8000/docs` 调一遍 `/healthz`、`/mcp/public`、`/v1/memory/capture`。
3. **按模块读 4 个核心文件**（由外到内）：
   - 网关调度：[oak_gateway/app.py](oak_gateway/app.py)
   - 记忆提炼内核：[mcp_hub/channel_memory.py](mcp_hub/channel_memory.py)（`UNIFIED_EXTRACT_SYSTEM` + `extract_memories_from_timeline`）
   - 动态提示词与渠道桥接：[deploy/vm2-dsh/oak-qq/engine.mjs](deploy/vm2-dsh/oak-qq/engine.mjs)（`prompt` / `tool` / `reply` 钩子）或 [deploy/enterprise-feishu/im_memory_service.py](deploy/enterprise-feishu/im_memory_service.py)
   - 后台控制面与压缩同步：[admin_panel/channel_hub.py](admin_panel/channel_hub.py)
4. **动手验证测试**：改任何模块后跑一遍 `tests/test_oak_gateway.py`、`tests/test_unified_extraction.py` 与 `tests/test_feishu_memory_service.py`，通过测试逆向理解契约与安全边界。

---

## 十、常见问题与排障速查

| 现象 | 常见原因 | 排查 / 解决 |
| :--- | :--- | :--- |
| 飞书群消息没提取出记忆或提炼返回空 | 后台提炼模型是带长思考（`-high`）的模型且 `maxTokens` 过小，思考耗尽配额导致 JSON 被截断 | 在 `/channels` 将提炼模型切换为非长思考模型或把 `Max Tokens` 调至 `8192–16384`，勾上「实时监测游标」后点「重提」 |
| 飞书长耗时 RAG 查询提示记忆工具暂不可用 | BGE Rerank 或网络抖动耗时超过旧版 15s 客户端超时 | 确保已部署最新 [im-memory.js](dsh-bundle/open-agent-kit/im-memory.js)（`45s`）与 [im_memory_service.py](deploy/enterprise-feishu/im_memory_service.py)（`60s` socket） |
| 群名称或部分历史群友仍显示 `oc_xxx` / `ou_xxx` | 应用尚未开通 `im:chat:readonly` 权限或历史消息未登记档案 | 在飞书开放平台补充 `im:chat:readonly` 权限，或在主控制台「用户档案与特定回复昵称」录入 `group-oc_xxx` / `ou_xxx` 中文别名 |
| 企业内网 IP 在记忆写入时被替换成 `[redacted]` | 默认防内网信息泄露策略生效 | 内网私有部署在 `/etc/open-agent-kit/open-agent-kit.env` 显式配置 `OAK_ALLOW_INTERNAL_IPS=1` |

---

## 十一、开源协议与安全声明

- 本项目采用 **[Apache License 2.0](LICENSE)** 开源协议，允许个人及企业自由使用、修改与商业分发，同时提供明确的专利授权条款。
- 所有示例配置均使用合成占位符与本地回环地址，严禁将真实 `.env`、`*.key`、`*.sqlite*` 提交到版本库（`tests/test_portal_and_rbac.py` 已内置防泄露静态扫描）。
- 如果本项目对你的企业知识库或智能体基础设施有所帮助，欢迎提交 Issue 与 Pull Request！
