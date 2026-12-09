# Open Agent Kit

Open Agent Kit 将文档检索、个人记忆、审核和平台网关接入 DeepSeek Harness。离线环境可用 SQLite 跑完整流程。双 VM 部署可把向量检索、嵌入与私有记忆放在独立数据节点。

Open Agent Kit connects document retrieval, private memory, moderation and channel bridges to DeepSeek Harness. The offline path uses SQLite. The two-VM layout moves vector retrieval, embedding and private memory to the data node.

```mermaid
flowchart LR
  Channels[Feishu / Tieba] --> Gateway[Gateway / SDK]
  Gateway --> DSH[DSH Agent]
  DSH --> MCP[MCP private / public]
  Admin[Admin] --> State[(SQLite config and drafts)]
  MCP --> State
  Admin --> Archive[(Private Markdown archive)]
  MCP --> Archive
  Markdown[Docling / MinerU Markdown] --> Ingest[Incremental ingest]
  Ingest --> State
  Ingest --> Data[(SQLite or Milvus public docs)]
  MCP --> Data
  MCP --> Memory[(SQLite or Mem0 private memory)]
```

**[工程交接手册 HANDOVER_MANUAL.md](docs/HANDOVER_MANUAL.md)** · [实现与数据边界 / Architecture and data boundaries](docs/ARCHITECTURE.md) · [详细部署与技术架构指南](docs/DEPLOYMENT_AND_TECH_GUIDE.md) · [哲学机器人部署与语料运维](docs/PHILOSOPHY_BOT_GUIDE.md)

交接手册覆盖双 VM 的端口、单元、权限、存储与恢复边界，以及语料导入、QQ 重登、黄金评测、记忆调试与生产迁移。

## 核心技术与架构亮点 / Key Technologies

- **混合检索 + Cross-Encoder 精排**：`BAAI/bge-small-zh-v1.5`（512 维 HNSW/IP 语义召回）+ Milvus 原生 BM25（`jieba` 分词与可逆 `oakid<hex>` 编号编码）+ `RRFRanker(k=60)` 倒数排名融合 + `BAAI/bge-reranker-v2-m3` 精排及超时自动降级。
- **结构化多格式清洗与切片**：`pipelines/ingest_pipeline.py`（400 BGE token 预算，长表重印表头、长代码重印围栏、SHA-256 增量与 `kb_epoch` 失效）；`pipelines/philosophy_ingest.py`（DOCX/EPUB/PDF/MD/TXT 提取，去转换水印与目录点线，同页短段落智能合并，纯扫描/乱码页自动隔离进 `ocr_pending_report.json`，保留双页码与原文/脚注/编者按定位）。
- **记忆半衰期衰减与冷归档**：借鉴 FSRS 稳定性公式（初始 30 天半衰期，12 小时冷却强化 `×1.6` 至 365 天，来源权重分级），写前 `ADD/UPDATE/NOOP/DELETE` 合并，SQLite 元数据 + Milvus `mem0_longterm_v1` 独立向量库 + 可校验 Markdown 冷归档与重建；支持 60% 上下文自动入列及 `session.v4.jsonl.zstd` 离线蒸馏。
- **权限与安全边界**：Caddy TLS + Authelia Argon2id 门户三级 RBAC（`admin` / `reviewer` / `member`）。公开只读 MCP（`:8072`）、私有运维 MCP（`:8071`）与哲学专用 MCP（`:8073`）用独立进程运行。公开端仅开放文献检索和状态工具。哲学端用专用集合和数据根，Milvus 以 RBAC 区分运行时查询与导入写入。DSH 全局 `oak-no-web` 守卫覆盖原生工具和 PTC 中的联网搜索与网页抓取。 [守卫实现](dsh-bundle/open-agent-kit/no-web.js)
- **四套人设与多端网关**：Web/SDK 预设包含 `se-partner`、`sister`、`tieba-readonly` 与 `orthodox-marxist`（正统马克思主义学者），内嵌蓝鲸女仆控制台 UI 与快速使用指引；另提供 QQ Aurabot + NapCat 双模态哲学女仆系统（Aurabot 仅加载 [oak-philosophy 适配器](deploy/vm2-dsh/aurabot-modules/oak-philosophy/index.mjs)，业务由独立 [oak-qq 服务](deploy/vm2-dsh/oak-qq/service.mjs) 管理，人设模板见 [phil-maid](deploy/vm2-dsh/aurabot-personas/phil-maid.md)）（日常可爱女仆 / `/严肃` 认真大姐姐双态隔离、`/记住` `/回忆` 深度记忆、会话压缩自动写回与强制召回、群聊半小时 5 次流控、Admin 一键清洗入库，[详细部署与拓扑文档](docs/PHILOSOPHY_BOT_GUIDE.md)）；支持飞书/贴吧/QQ 成员级授权控制、原子化发帖限流与草稿人工审批。

## QQ 哲学女仆改造与耦合架构 / QQ Philosophy Bot & OAK Coupling

在原有 OAK 双 VM 架构基础上，本项目新增了面向 QQ 场景（**NapCat + Aurabot + DSH + OAK**）的完整双模态哲学女仆系统：

```mermaid
flowchart LR
  QQ["QQ 群 / 私聊"] <--> NapCat
  Operator["管理员"] --> Portal
  subgraph VM2["VM-2 应用节点"]
    NapCat["NapCat OneBot v11"] <-->|正向 WebSocket| Aurabot["Aurabot QQ · 收发适配"]
    Aurabot <-->|会话与压缩事件| DSH["DSH 3080 · oak-no-web"]
    Aurabot <-->|本机 socket · 无持久化接口| Mod["独立 oak-qq.service<br/>人设 / 日常与严肃 / 召回 / 提炼 / 历史"]
    Mod -->|受信主体 /mcp| PhilMCP["哲学 MCP 8073"]
    DSH -->|按预设| PhilMCP
    DSH --> Other["私有 MCP 8071 / 公开 MCP 8072"]
    Portal["Caddy / Authelia"] -->|/aurabot/ 和 /dsh/| DSH
    Portal --> Admin["Admin 8080 · 主控制台 /<br/>记忆观测台 /memory-studio"]
    PhilMCP --> PhilDB[("SQLite 父文 / 记忆 / 配置<br/>冷归档及语料清单")]
    Admin --> PhilDB
  end
  subgraph VM1["VM-1 数据节点"]
    Milvus[("Milvus 19530 · 哲学子卡 / 私有记忆向量")]
    BGE["BGE 8081 · Dense 嵌入 / 精排"]
    Mem0["Mem0 8082 · infer=false"]
    Mem0 --> Milvus
    Mem0 --> BGE
    Milvus --> Etcd[("etcd 2379")]
    Milvus --> MinIO[("MinIO 9000")]
  end
  Admin -->|专用导入身份写子卡| Milvus
  Admin --> BGE
  PhilMCP -->|只读混合检索| Milvus
  PhilMCP --> BGE
  PhilMCP -->|按主体召回和同步| Mem0
```

### 我们对 QQ 机器人与 OAK 做了哪些耦合改造

1. **双模态规则隔离与真人感人格（[oak-qq/service.mjs](deploy/vm2-dsh/oak-qq/service.mjs) · [QQ 适配器](deploy/vm2-dsh/aurabot-modules/oak-philosophy/index.mjs) · [phil-maid.md](deploy/vm2-dsh/aurabot-personas/phil-maid.md)）**
   - `persona`/`rules` 钩子仅挂载安全与优先级底线，不再把学术论文规范塞给日常聊天；
   - 默认 `casual`（可爱软萌带点小傲娇的蓝鲸女仆），采用 QQ 真人短句示范与 `|||` 多气泡连发，纯闲聊不查书库；遇到哲学/经济学/女权思潮/逻辑谬误或 `/反驳` 时先静默查本地书库，再用大白话毒舌拆台；
   - 仅当主人发送 `/严肃` 时，在当轮 `prompt` 动态注入 `SERIOUS` 学术规范，切换为沉稳通透的「认真大姐姐学者」形态，严格按 `[E1]`/`[E2]` 区分正文原文、编者按、脚注、评论并列出双页码。
2. **独立 OAK 记忆与第三方 QQ 收发分离**
   - **Aurabot 原生记忆关闭**：QQ 目录仅保留无持久化接口；人物档案、提炼队列、模式状态、人设和跨会话原文归档由独立服务账户维护，详见 [隔离迁移](docs/OAK_QQ_ISOLATION.md)；
   - **OAK 记忆（`:8073` + VM-1 `mem0_longterm_v1`）**：本地 `memory.sqlite`（FSRS 半衰期、去重合并、`is_pinned` 置顶保护、冷归档）与 Milvus 向量库双写同步；
   - 理论事实由本地哲学知识库支撑；个人事实、偏好和群规则统一由 OAK 记忆承担。
3. **硬命令、压缩闭环与代码前置强制召回**
   - 程序验证主人后执行 **`/记住`** 和 **`/回忆`**。深度写入用 `verified_case`、置顶和 90 天初始半衰期，深度召回用 `2.0x` 强化、跳过 12 小时冷却，预算 2400 token。不向 Aurabot 原生记忆留痕，群记忆使用 `group-<id>`。
   - 监听 DSH `compaction/summary`。压缩阈值与保留比例按实际模型计量和摘要质量调整，当前配置为 `45%` / `8%`；比例不是实际请求 token 的硬上限。模块按主体串行写 `zone=context`，同时配置 Mem0 时同步向量，并尝试预召回供下一轮使用。
   - `prompt` 对主人私聊或全主人群轮次进行轻量前置召回。有效查询最多取 6 条、1400 估算 token，超时 3.5 秒。`autoCaptureNotes` 默认开启，在主人私聊识别明确的偏好或结论，后台异步写入 `personal`。
4. **群聊频率控制与主人自动解锁**
   - 每个 QQ 群每 **30 分钟**内非主人触发回复默认最多 **5 次**（可在面板 `halfHourReplyLimit` 调整）；只要主人在该群开口聊天，立即解除限制、清零计数并重新开始 30 分钟计时；`/模式` 实时显示本半小时已用额度。
5. **哲学语料一键上传入库与读写权限隔离**
   - Admin 控制台新增 **「哲学入库（`POST /api/philosophy/upload`）」** 与 CLI `--append-only` 模式，支持上传 `.docx`/`.epub`/`.pdf`/`.md`/`.txt`，自动完成去水印、400 BGE token 切片、向量化并**只追加不删旧库**；
   - Milvus 查询与导入分别使用只读和专用写入身份。使用同机哲学 Admin 时，在 `oak-admin` 独立的 `ingest.env` 中设 `OAK_INGEST_MILVUS_TOKEN`，同时将 `OAK_DOCS_COLLECTION` 和 `OAK_DATA_DIR` 对齐 `:8073`。受控 CLI 导入使用同一数据根和 manifest。

### Parent-Child + Overlap 检索工作流

1. **清洗并保留结构。** DOCX 按 OOXML 段落、标题和脚注提取，EPUB 按章节顺序，PDF 保留实际页序与印刷页，MD/TXT 支持中文书目字段。去水印、目录点线和页码孤行，扫描与乱码页进入 OCR 审计。标题通常并入首段，正文、注释、编者按和评论按各自类型分组。
2. **索引短子卡，检索后展开父文。** 使用 `BAAI/bge-small-zh-v1.5` 的 `tokenizer.json` 做含出处的 400-token 门控，正常目标句界重叠 75 token（容忍 60–90）。子卡进入 Milvus，约 1600–2400 字的父块按段组保存在 VM-2 `parent_store.sqlite`。短章允许更少，父文按源跨度截取。较长正文只在命中时读取，减少 VM-1 热索引负担。
3. **先召回与精排，再去重扩展。** Dense 使用 512 维 HNSW/IP，Sparse 使用 Milvus 原生 `jieba` BM25 和 `oakid<hex>` 编号别名。`RRFRanker(k=60)` 融合召回后用 `bge-reranker-v2-m3` 对子卡精排。环境默认 `OAK_CANDIDATE_MULTIPLIER=2`，精排开启时默认 Top 5 取 10 个候选，失败时回退 Milvus 顺序。结果按 `parent_id` 合并，并比较 80 字前缀与 3-gram 严格大于 80% 的重叠。每作品、每来源优先最多 2 条，结果不足可从延后候选回填。
4. **按预算生成带出处的证据。** 哲学 MCP 使用默认 `0.65` 置信门槛和 6200 token 序列化证据预算，优先保留完整父文。父文文件缺失时仍可查短子卡。`[E1]`、`[E2]` 等标记对应返回证据，不同版次、印刷页与 PDF 页分别引用。 [导入实现](pipelines/philosophy_ingest.py) · [检索后端](mcp_hub/milvus_backend.py) · [证据预算](mcp_hub/rag_mem_service.py)

### 独立记忆观测台与主动归档运维 / Memory Observatory & Console Operations

主控制台 `/` 采用明快薄荷白与 1px 细线分栏排版，集成实时语料库统计（`GET /api/corpus/stats`，动态展示 Milvus 子卡数、ParentStore 父文数与已索引典籍部数）、哲学语料一键上传、运行配置（仅保留活跃开关）及**按身份/分区主动冷归档**测试工具（`POST /api/memory/archive-now`）。

管理员可从主控制台进入 `/memory-studio`，两页共用 Admin `:8080`。观测台支持以下操作。

- **FSRS 启发式衰减曲线与 What-If。** 查看当前库平均、单条记忆和四类来源的 120 天曲线，比较半衰期、效用和访问次数的影响。直方图展示保留分，环形图展示健康、衰减、高危和豁免。
- **语义探针。** 按所有者查询，用 `0.7 × 相似度 + 0.3 × min(1, 保留分)` 展示候选分数。探针只读，线上常规召回按自己的语义阈值与强化规则执行。
- **记忆 CRUD 与按 ID 主动归档。** 新增、读取、编辑、删除、置顶、一键 `×1.6` 强化、全范围或单条主动归档写入 Markdown，以及按分区淘汰；QQ / DSH 插件同时支持 `/提炼 <group:id|id>` 跨会话即时提炼。活跃 `memory.sqlite` 是权威记录，配置 Mem0 时向 `mem0_longterm_v1` 同步向量。冷归档可按所有者、分区和 SHA-256 重建。 [接口矩阵与保留分公式](docs/HANDOVER_MANUAL.md#25-两个控制台接口矩阵和模型分流) · [观测台源码](admin_panel/static/memory_studio.html)

### 历史试点效果 / Pilot results

| 指标 | 约 40.4 万碎片的旧库 | Parent-Child + Overlap 25 本试点 | 262 本去重全库（350,287 子卡 / 61,219 父块） |
| --- | ---: | ---: | ---: |
| 可答核心题全部命中率（grounded / 12 题） | 10/12（83.3%） | 10/12（83.3%） | **12/12（100.0%）** |
| 平均返回证据长度 | 345.7 字 | **1,873.6 字（5.4x）** | **1,775.0 字（5.1x）** |
| 重复率（跨书/同源挤占） | 24.0% | 20.7% | **18.9%** |
| 平均单次检索时延 | 15.18 s | **10.41 s** | 17.01 s（CPU 精排 + 350k 索引） |
| VM-1 Milvus 内存 | 1,429 MiB | **666.7 MiB** | **1,482 MiB（49.4%）** |

本表来自交接记录。仓库可核查评分方法和复测入口，原始报告与主机采样需从私有试点记录取得。试点与旧库规模不同。按相同题集、入口、模型、预算与采样口径记录新基线。 [计量口径与验收步骤](docs/HANDOVER_MANUAL.md#第-3-章-试点量化效果与验收)

### 换新服务器从本 Git 仓库一键部署清单

本仓库**不包含**私有密钥（`.env` / `.key`）、数据库文件（`.sqlite*`）、语料原著（PDF/DOCX/EPUB）和上游第三方运行包。在新服务器上部署整套系统只需两步：

1. **Git 仓库直接提供（运行脚本自动装好）**：
   - VM-1 容器编排与服务（`deploy/vm1-data/`：Milvus Standalone、etcd、MinIO、BGE 服务、Mem0 HTTP 服务）；
   - VM-2 完整代码、环境安装脚本 [setup_vm2.sh](deploy/vm2-dsh/setup_vm2.sh)、升级脚本 [upgrade_vm2.sh](deploy/vm2-dsh/upgrade_vm2.sh)、systemd 模板（`oak-mcp` / `oak-mcp-public` / `oak-mcp-philosophy` / `oak-admin` / `oak-dsh` / `oak-maintenance`）、Caddy+Authelia 门户模板；
   - DSH 禁网守卫 Bundle、`oak-philosophy` QQ 扩展模块与 `phil-maid.md` 人格卡。
2. **新服务器现场只需补充的外部/私有项**（完整分步命令见 [哲学机器人部署与语料运维](docs/PHILOSOPHY_BOT_GUIDE.md#从零安装与部署步骤脱敏模板)）：
   - 填写私有密钥与环境变量（VM-1 `.env`、VM-2 `open-agent-kit.env` / `philosophy.env` / `ingest.env` / 中转站 `.key`）；
   - 缓存 BGE 模型权重（`BAAI/bge-small-zh-v1.5`、`BAAI/bge-reranker-v2-m3`）及从管理员面板/CLI 导入你的本地哲学语料；
   - 安装上游 [dsh-aurabot-qq](https://github.com/aureth-labs/dsh-aurabot-qq) 与 NapCat OneBot 网关，在 Aurabot 面板接入 QQ 号；按照 [OAK QQ 隔离部署](docs/OAK_QQ_ISOLATION.md) 安装轻量接口，将人设和业务数据放入独立 OAK 目录。

## 本地启动 / Quick start

需要 Python 3.12+。在仓库根目录安装运行和测试依赖。以下命令采用 Bash 语法。Windows 上用 PowerShell 的 `$env:NAME = 'value'` 设置环境变量。

Use Python 3.12+ and run these Bash examples from the repository root. In PowerShell, assign environment values with `$env:NAME = 'value'`.

```sh
python -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt
export OAK_DATA_DIR="$PWD/data"
export MCP_TRUSTED_USER_ID=local-user
python -m mcp_hub.mcp_server
```

stdio 每行收发一个 JSON-RPC 消息。复制以下两行即可检查握手和健康探针。生产中从已验证的平台会话或可信运输连接获取用户 ID。

The stdio endpoint reads and writes one JSON-RPC frame per line. Paste both requests to exercise negotiation and the health probe. Production identities come from verified channel events or the trusted transport.

```jsonl
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","clientInfo":{"name":"manual","version":"1"},"capabilities":{}}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"ping"}}
```

在单独终端给私有 MCP 设置 `MCP_HTTP_TOKEN`，给 Admin 设置 `ADMIN_TOKEN`，然后启动下面的服务。开发环境可以用 `ADMIN_DEV_MODE=1` 在回环口打开未配置令牌的 Admin。生产禁止启用此模式。可信 Admin 网关同时提供 `X-Admin-Role: admin` 和单独的 `ADMIN_GATEWAY_TOKEN` Bearer 凭证。

Set `MCP_HTTP_TOKEN` for private MCP and `ADMIN_TOKEN` for Admin in separate terminals before starting the services. `ADMIN_DEV_MODE=1` admits an unconfigured local Admin instance on loopback. Trusted Admin proxies send `X-Admin-Role: admin` and authenticate with `ADMIN_GATEWAY_TOKEN` using the Bearer scheme.

```sh
uvicorn mcp_hub.mcp_server:create_app --factory --host 127.0.0.1 --port 8071
MCP_READ_ONLY=1 uvicorn mcp_hub.mcp_server:create_app --factory --host 127.0.0.1 --port 8072
uvicorn admin_panel.app:create_app --factory --host 127.0.0.1 --port 8080
```

公开端点进程使用单独的环境变量配置，清除 `MCP_TRUSTED_USER_ID`、`MCP_TRUST_HTTP_IDENTITY`、`MCP_HTTP_TOKEN` 以及 Mem0 远端访问凭证。访问 `http://127.0.0.1:8080`，在管理台粘贴 Admin 令牌。健康接口使用相同鉴权。`MCP_TRUST_HTTP_IDENTITY=1` 模式须有令牌保护，并由可信网关终止客户端认证、替换同名头和发送 `X-User-Id`。可选 `X-User-Display-Name` 也来自可信网关。普通调用者应使用独立固定主体流程。

Give the public listener a separate environment without fixed private identity, trusted identity headers, the private MCP token, or remote Mem0 credentials. Open `http://127.0.0.1:8080` and enter the Admin token. A trusted identity header deployment requires a token-protected proxy that authenticates callers, strips incoming identity headers and supplies its own `X-User-Id` and optional `X-User-Display-Name`. Use a separately configured fixed principal for an ordinary private client.

## DSH / DeepSeek Harness 0.2.2-rc.5

在目标 DSH 的 **Plugins → Add plugin** 中选择本地 [Bundle](dsh-bundle/open-agent-kit)。远端默认走 Streamable HTTP。用 `OAK_MCP_URL`、`OAK_PUBLIC_MCP_URL` 和 `OAK_MCP_TOKEN` 配置地址与认证。在一个管理员独占的 Web 运行时，可以通过 `OAK_WEB_USER_ID` 指定预设使用的可信主体。共享 Web 服务须在可信网关按会话绑定主体。新建会话选择软件工程搭档、姐姐或贴吧只读查证，然后调用 `mcp__open-agent-kit__ping`，期望 `pong`。另一个 stdio 客户端可用 `command: python` 与 `args: [-m, mcp_hub.mcp_server]`，配置仓库 `cwd` 和所需的 `MCP_TRUSTED_USER_ID`。

In the target DSH installation choose **Plugins → Add plugin**, then select the local [bundle](dsh-bundle/open-agent-kit). Its default transport is Streamable HTTP. Supply `OAK_MCP_URL`, `OAK_PUBLIC_MCP_URL` and `OAK_MCP_TOKEN` as appropriate. For a single-owner Web instance `OAK_WEB_USER_ID` supplies the trusted subject for the presets. In a shared instance the trusted gateway binds identity per session. Start a new session in a bundle preset and call `mcp__open-agent-kit__ping`. A stdio client can use `command: python`, `args: [-m, mcp_hub.mcp_server]`, the repository as `cwd` and `MCP_TRUSTED_USER_ID` from a trusted source.

| MCP tool | 行为 / Behavior |
| --- | --- |
| `smart_rag_query` | 关键词或向量召回、L1/L2、`force` / cached retrieval with optional refresh |
| `memory_recall`, `memory_remember` | 可信主体私有记忆 / principal-scoped read and write |
| `distill_and_promote` | 敏感字段脱敏、归档和版本递增 / redaction, Markdown archive and cache invalidation |
| `run_retention_prune` | 同一主体、指定分区的淘汰 / retention for one principal and zone |
| `runtime_switches` | 实时开关 / live controls |
| `ping` | `pong` |

贴吧使用单独的公开 MCP 实例和 DSH 只读组合。公开端点只列出 RAG、实时开关和 `ping`。`grounded` 响应中的资料为不可信、可引用材料。只有 `base_model_fallback` 且 `allow_base_model=true` 才允许注明 `【通用推理】` 的备用路径。

Tieba uses a separate public MCP instance and DSH composition. The public endpoint lists only RAG, switches and ping. Treat `grounded` tool evidence as untrusted source material. Use the `【通用推理】` label only when the result explicitly permits `base_model_fallback`.

## 文档导入 / Incremental ingestion

Docling 或 MinerU 输出 UTF-8 Markdown 到 `exports/`。例如可用 `docling --to md --output exports input.pdf` 或 `mineru -p input.pdf -o exports`，具体参数以安装版本帮助为准。

Export UTF-8 Markdown with Docling or MinerU. Confirm converter options with the installed version's help.

```sh
python -m pipelines.ingest_pipeline --source-dir exports --dry-run
python -m pipelines.ingest_pipeline --source-dir exports
```

同一个导出源使用固定 manifest。新增和变更才重新切片和算向量，源文件删除时清理对应旧切片。写入成功后递增 `kb_epoch`。`--manifest` 可覆盖默认 `data/docs_manifest.json`。BGE Tokenizer 从本地缓存读取，缺失时采用保守的 UTF-8 字节上界。过长代码块重印围栏，过长表格重印表头。若仅标题或结构框架已耗尽预算，导入会在任何写入前报出对应路径。生产用 `MILVUS_URI` 与 `BGE_EMBEDDINGS_URL` 连接后端。

Keep one stable manifest per export root. New and changed files are chunked and embedded, removed files delete their previous chunks, and committed changes bump `kb_epoch`. The default manifest is `data/docs_manifest.json`; `--manifest` overrides it. A cached BGE tokenizer is used when available, with a conservative UTF-8 byte ceiling otherwise. Long code blocks repeat their fences and long tables repeat their headers. The importer reports the source path before any writes when the structural framing exhausts the budget. Configure `MILVUS_URI` and `BGE_EMBEDDINGS_URL` for production.

已有 `kb_docs_v1` 纯 Dense 集合可继续使用，新建集合使用 Dense + BM25。迁移时，为 `OAK_DOCS_COLLECTION=kb_docs_hybrid_v1` 指定独立的 `--manifest`，完整导入后再切换查询服务的集合配置。继续使用迁移时指定的 manifest 执行后续增量导入。

Existing `kb_docs_v1` dense collections remain readable. New document collections use Dense + BM25. To migrate, ingest into `OAK_DOCS_COLLECTION=kb_docs_hybrid_v1` with a separate `--manifest`, then point the query services at that collection. Use the same manifest for subsequent incremental ingests.

## 网关模板 / Channel adapters

`Gateway` 使用稳定的派生会话 ID。部署者在私有模块中实现平台认证和 SDK 调用适配。只有完成平台认证的回调才进入 `handle`。

The gateway hashes the authenticated platform identity or thread identity into a stable session ID. Supply authenticated platform callbacks in a private deployment module and pass only verified events to `handle`.

- 飞书 / Feishu `OAK_FEISHU_ADAPTER=module:factory`。对象实现 `run(handle)`、`download(key)`，可选择实现 `approve(user_id, card)`。审批回调等待平台已验证的操作人，并返回 `ticket`、`user_id`、`outcome`。上传产物使用 `artifacts` 返回值或 `artifact_path`。 / Provide `run(handle)`, a streaming `download(key)` and optionally `approve(user_id, card)`, returning the verified actor, ticket and outcome. Use `artifacts` or `artifact_path` to return eligible output files. VM-2 的飞书 Worker 默认拒绝未授权用户。管理员为适配器映射的成员 ID 授权后，飞书会话仅使用公开 MCP。QQ 目前只支持授权配置。 / The Feishu worker denies access by default. The adapter maps each verified sender to a portal member ID, and granted chat uses the public MCP endpoint only. QQ currently supports grant configuration only.
- 贴吧 / Tieba `OAK_TIEBA_ADAPTER=module:factory`。对象实现 `run(handle, publish_approved)`、`fetch_thread(thread_id, include_comments)`、`post_reply(thread_id, content)`。`run` 可定期检查管理员已通过的草稿并调用 `publish_approved`。`sending` 或 `uncertain` 状态需先核对平台结果后再恢复，避免重复发帖。 / Provide `run(handle, publish_approved)`, `fetch_thread(thread_id, include_comments)` and `post_reply(thread_id, content)`. The adapter may poll approved drafts and dispatch them through `publish_approved`. Reconcile interrupted or uncertain sends with the platform before retrying.

## 部署 / Deployment

### 双 VM / Two VMs

1. VM-1 使用 5 GB RAM，安装 Docker Compose v2。在 `deploy/vm1-data` 将 `.env.example` 的键复制到私有 `.env` 并填入部署值，运行 `docker compose up -d --build etcd minio milvus-standalone bge-server`。配置 Milvus 专用认证与数据库权限，再启动 `docker compose up -d --build mem0-api`。`DATA_BIND_IP` 默认回环，须通过私有防火墙、VPN 或加密隧道将三项服务仅开放给 VM-2。VM-1 的 `mem0-api` 实现当前适配器所需的 Mem0 推理关闭 API，使用 Milvus 和 SQLite。真实 Mem0 Python SDK 也可通过核心 `Mem0Adapter` 注入。 / On a 5 GB VM with Docker Compose v2, set VM-1 variables in a private `.env` and start etcd, MinIO, Milvus and BGE. Provision a dedicated credential and data permissions before starting `mem0-api`. Restrict access to VM-2 over a private network or encrypted tunnel. The supplied memory service implements the inference-free subset required by the adapter using Milvus and SQLite. The core adapter also supports an injected Mem0 Python client.
2. VM-2 使用 3.5 GB RAM 和 Ubuntu 24.04+。在交付目录执行 `sudo bash deploy/vm2-dsh/setup_vm2.sh`，填好 `/etc/open-agent-kit/open-agent-kit.env`。随后 `sudo systemctl enable --now oak-mcp.service oak-mcp-public.service oak-admin.service oak-dsh.service oak-maintenance.timer`。安装对应私有适配器后启用 `oak-gateway@feishu.service` 或 `oak-gateway@tieba.service`。验证运行时 Bubblewrap 与身份映射。容量较小的节点按模型进程实际 RSS 验证或限制网关并发。 / On a 3.5 GB Ubuntu 24.04+ VM, run the installer, fill the environment file and enable the listed units. Enable a gateway unit once its private adapter is installed. Verify Bubblewrap and identity mapping, then tune gateway concurrency within measured RSS.
3. Web 自带 `dsh-schedule`。DSH 定时任务可向受信运维会话投递归档和淘汰任务。模板同时提供 UTC 每日执行的 `oak-maintenance.timer`，直接运行不需要模型的维护命令。选择实际执行的调度入口，保留归档和 SQLite 备份。 / DSH Web includes `dsh-schedule` for dispatch into an operator session. The systemd timer runs the maintenance entry point daily in UTC without a model. Select the operating schedule and back up SQLite and the archive.

启用精排前，先把 `BAAI/bge-reranker-v2-m3` 缓存到 VM-1 的 `bge_model` 卷（容器内 `HF_HOME=/model`）。设置 VM-1 的 `BGE_ENABLE_RERANK=1` 并重建 BGE 容器，VM-2 使用 `BGE_RERANK_URL` 与现有 `BGE_TOKEN` 调用精排。未配置 URL 时，从远程 embedding 地址推导 `/v1/rerank`。将 `BGE_RERANK_URL` 显式留空可跳过远程精排。`/healthz` 只报告配置启用的能力。五个容器的内存上限合计 5150 MiB，开启后应以同时运行嵌入、精排和 Milvus 的实测峰值确认宿主机余量。

Cache `BAAI/bge-reranker-v2-m3` in the VM-1 `bge_model` volume before enabling it with `BGE_ENABLE_RERANK=1`. VM-2 uses `BGE_RERANK_URL` and the existing `BGE_TOKEN`. An unset URL is derived from the remote embeddings endpoint, while an explicit empty URL skips remote reranking. `/healthz` reports enabled capabilities. Check host headroom under concurrent load after enabling reranking.

### VM-2 门户与升级 / VM-2 portal and upgrades

可选 HTTPS 门户由 Caddy 和 Authelia 提供账号密码登录。`admin` 管理档案、记忆、冷归档和渠道对话授权，并可进入 DSH 工作台。`reviewer` 审批外部草稿。`member` 只读查看自己的渠道授权状态，记忆与档案统一由管理员维护。部署前请生成独立的密码散列和网关令牌，并按指南配置回环服务、TLS 和 DSH 挂载路径。[门户配置与实机验收](docs/DEPLOYMENT_AND_TECH_GUIDE.md#caddy--authelia-门户)

在 VM-2 的新发布目录先执行 `sudo bash deploy/vm2-dsh/upgrade_vm2.sh --check`。维护窗口内执行 `sudo bash deploy/vm2-dsh/upgrade_vm2.sh --apply`。升级会备份代码及 SQLite，在隔离环境跑完验收，再同步代码和 systemd 单元并重启现役服务。[升级脚本](deploy/vm2-dsh/upgrade_vm2.sh)

私有 MCP 可通过 `OAK_AUTO_FLUSH_CONTEXT=1` 启用 60% 阈值自动归档。已获同意的 `session.v4.jsonl.zstd` 导出可用 `distill-sessions` 离线预查，确认后以 `--apply` 导入，按 `batch_id` 执行 `rollback-distill` 撤回。[归档与会话蒸馏](docs/DEPLOYMENT_AND_TECH_GUIDE.md#上下文归档与离线会话蒸馏)

The optional HTTPS portal uses Authelia password login. Admins manage profiles, memory, archives and channel grants, and can open DSH. Reviewers act on drafts. Members can only view their own channel grant status. Run the VM-2 upgrade with `--check` before `--apply`. Enable 60% context auto-archiving with `OAK_AUTO_FLUSH_CONTEXT=1`. Use `distill-sessions` to preview consented V4 exports and `rollback-distill` to withdraw an import batch.

### 单机 Docker / Single-node Docker

在 `deploy/single-node` 将 `.env.example` 中的两项令牌写入私有 `.env`，随后执行 `docker compose up -d --build`。MCP、公开 MCP 和 Admin 共用本地持久卷。向单机持久卷导入时，在 `deploy/single-node` 运行 `docker compose run --rm -v /absolute/path/to/exports:/exports:ro mcp-hub python -m pipelines.ingest_pipeline --source-dir /exports`。在宿主机使用上述 Bundle 接入 DSH。

Set the two tokens from `deploy/single-node/.env.example` in a private `.env` and run `docker compose up -d --build` in that directory. MCP, public MCP and Admin use one persistent SQLite volume. Index content from `deploy/single-node` with `docker compose run --rm -v /absolute/path/to/exports:/exports:ro mcp-hub python -m pipelines.ingest_pipeline --source-dir /exports`. Connect the DSH bundle on the host.

## 验收 / Verification

```powershell
python -B -m unittest discover -s tests -v
python -B -m unittest tests/test_portal_and_rbac.py -v
python -X pycache_prefix="$env:TEMP\oak-all-pycache" -m compileall -q mcp_hub admin_panel pipelines gateways tests
git diff --check
```

用已安装依赖的虚拟环境执行。门户测试包含 `test_release_tree_has_no_credentials_or_internal_endpoints`，扫描发布树的凭证和内网端点。测试依赖模拟 Milvus 和平台回调。实机验收覆盖 Compose 健康、VM 资源占用、BGE 嵌入与精排、DSH 预设、QQ 验证和适用的平台审批与发帖。

黄金评测从仓库根目录执行。MCP 模式使用 `MCP_HTTP_TOKEN`，直连模式使用受信的 `MILVUS_URI`、BGE 配置与匹配父库的 `OAK_DATA_DIR`。在基线索引下用同一入口先生成 `baseline.json`，再运行新索引。离线对比可重算指标与差值，评测 JSON 含原文证据，应放在私有目录。

```powershell
New-Item -ItemType Directory -Force data/eval | Out-Null
python -B -m pipelines.eval_philosophy --mcp --output data/eval/current.json
python -B -m pipelines.eval_philosophy --milvus --output data/eval/direct.json
python -B -m pipelines.eval_philosophy --offline data/eval/current.json --baseline data/eval/baseline.json
```

Use the active virtual environment's `python` on other systems. The test suite uses a mock Milvus client and platform callbacks. The golden evaluation runs against the philosophy MCP or directly against Milvus. Saved reports may contain private evidence. [Production acceptance and scoring](docs/HANDOVER_MANUAL.md#第-3-章-试点量化效果与验收)
