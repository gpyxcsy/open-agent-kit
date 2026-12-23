# Open Agent Kit 工程交接手册

> **2026-12-23 最新生产更新（Git `main`：`2b4ab93`）**：
> 1. **核心 4 容器 + 统一网关**：VM135 核心后端已从旧的 4 个 systemd 进程（`oak-mcp`、`oak-mcp-public`、`oak-mcp-philosophy`、`oak-admin`）切换为 **4 容器分布式 Docker `oak-prod` + 统一 API 网关 `gateway:8000`**（见 [PRODUCTION_PIPELINE_AND_ARCHITECTURE.md](PRODUCTION_PIPELINE_AND_ARCHITECTURE.md) 与 [docker-compose.prod.yml](../deploy/vm2-dsh/docker-compose.prod.yml)）；`oak-qq` 与 `oak-tieba-mem` 均经 `gateway:8000` 访问，后台经 `/run:/host-run` 读取双通道 Unix socket；`oak-watchdog.service` 已同步改为监控 `oak-dsh,oak-qq,oak-tieba,oak-tieba-mem,docker,caddy,authelia` 并探活 `127.0.0.1:8000/healthz`（原备份 `/etc/systemd/system/oak-watchdog.service.bak-20261223`）。
> 2. **统一 Profile 化全量编排**：新增 [deploy/compose/README.md](../deploy/compose/README.md)（默认 5 核心容器：`gateway` / `admin-panel` / `mcp-core` / `memory-engine` / `maintenance`，可选 `--profile vector/qq/tieba/portal`，免 SSH 免密、无 Master 节点，单机/跨机共用一套编排）。
> 3. **三端记忆质量、防重与统一压缩提炼**：
>    - `mcp_hub/channel_memory.py` 新增唯一权威逐行状态机 `strip_compaction_template()` 与 `is_tieba_rule_or_ops_noise()`（剥离 `Intent and Constraints`、`Primary Request and Intent`、`Current State`、`Next Action`、`Next Steps`）；
>    - QQ / 贴吧 / 飞书三端 `compaction/summary` 统一先剥模板再走 AI 提炼（`extract_memories_from_timeline` / `extractMemories`），空提炼直接丢弃不写入 `zone='context'`；
>    - `mcp_hub/rag_mem_service.py` 召回权重改为 **`0.95 × 相似度 + 0.05 × FSRS`**（弱命中 `< 0.55` 不强化，置顶走 `resident_rows`；两端现网热调 `mem_recall_min_score=0.38`、`mem_cooldown_hours=48`），`distill_and_promote(zone='context')` 拒收纯模板，`memory_remember` 对 `tieba_forum` 拒收规则/额度复读；
>    - `mcp_hub/mem0_adapter.py` 升级近义去重：数字/字面量与极性一致时，`score >= 0.78` 或 **`bigram Jaccard >= 0.72`** 直接 `NOOP` 合并；
>    - `/memory-studio` 新增创建/访问时间排序（`created_desc`/`created_asc`/`recent`/`access_asc`）并修复第 6 名及以后所有者点「查看此范围」无法切换的 Bug。
> 4. **贴吧稳定性、吧友识别与防烧卡改造**：
>    - `tieba_history.sqlite` 新增隔离表 `tieba_user_notes` + loopback `/user-observe` & `/user-history` + 只读工具 `tieba_user_history`（自动沉淀吧友 UID 与实质发言）；
>    - 修复 `@`/楼中楼关闭时模型误调用导致空跑（3 层防护）；
>    - 新增手动 **「跳过冷却立即跑」**（仅 `trigger='manual'` 生效，仍受 `ROUND_BUSY` 单轮锁与每日上限保护）、`SESSION_LOCKED` **启动前自动回退一次性临时会话**（不改 `sessions.json`、继承 `ignoreCooldown`、仅锁错误重试防烧卡）；
>    - 新增 **`maxThreadAgeDays`**（默认 `14` 天，`0=不限`）过滤老坟帖、单轮 `tieba_thread` 读帖预算硬上限（`readPerRound`）、`tieba_settings`/`tieba_persona` 单轮缓存、短冷却允许一轮多回；
>    - 设置页 `client.js` 修复 401/302/HTML 轮询提示、重整 2×2 对称卡片布局并去重重复错误红框。
> 5. **云端飞书（`103.121.92.31`）**：已同步升级统一提炼内核、近义防重、逐行模板剥离、压缩 AI 提炼与防滚雪球召回（`oak-feishu-mem`、`oak-admin`、`oak-mcp`、`oak-mcp-public`、`oak-dsh`、`caddy`、`authelia` 全 `active`，5 个 Docker 数据容器 `healthy`）。
>
> 本文下文保留原双 VM 细节、故障域与回滚基线供参考。

适用于接管 QQ 哲学机器人、双 VM 检索与记忆服务、管理控制台和生产发布的工程师。独立运行的 SQLite 体验环境见 [项目首页](../README.md#本地启动--quick-start)。门户部署细节见 [部署与技术架构指南](DEPLOYMENT_AND_TECH_GUIDE.md)，QQ 和 DSH 预设入口见 [哲学机器人部署与语料运维](PHILOSOPHY_BOT_GUIDE.md)。

## 第 1 章 系统定位与双 VM 拓扑

Open Agent Kit 把本地文献证据、按身份隔离的长期记忆、渠道会话和管理操作接入 DeepSeek Harness（DSH）。哲学实例让 QQ 群聊和私聊通过同一机器人使用日常和严肃两种表达，理论依据来自专用原典库。应用节点掌握会话授权、缓存、父文和记忆的业务状态，数据节点承担嵌入、精排、向量索引和对象持久化。通用运维知识 MCP、公开 MCP 和哲学 MCP 是三个进程。哲学和运维也可部署在各自的双 VM 上，下面画的是一个应用节点的服务边界。

```mermaid
flowchart LR
  QQ["QQ 群聊 / 私聊"] <-->|QQ 会话| NAP
  Operator["管理员浏览器"] -->|HTTPS 443| CADDY
  subgraph App["VM-2 应用节点 · VM2_APP_IP"]
    NAP["NapCat / 外部 OneBot v11 网关<br/>WS 3001 示例 · WebUI 6099 按现场配置"]
    NAP <-->|OneBot v11 正向 WebSocket| AURA["Aurabot QQ 插件<br/>权限 / 模型选择 / 社交记忆"]
    AURA <-->|宿主会话与压缩事件| DSH["DSH Web 3080 · oak-dsh.service"]
    AURA <-->|persona / rules / prompt / reply / tool| MOD["oak-philosophy + phil-maid"]
    MOD -->|受信主体 + JSON-RPC POST /mcp| PHIL["8073 · oak-mcp-philosophy.service"]
    DSH -->|按预设选择| PHIL
    DSH --> MCP["8071 私有 / 8072 公开 · oak-mcp.service / oak-mcp-public.service"]
    CADDY["Caddy HTTPS"] -->|forward auth| AUTH["9091 · authelia.service"]
    CADDY -->|管理员 /aurabot/ 与 /dsh/| DSH
    CADDY -->|/ 与 /memory-studio| ADMIN["8080 · oak-admin.service"]
    ADMIN --> PUBLICUI["/ 主控制台 · 语料 / 配置 / 归档"]
    ADMIN --> STUDIO["/memory-studio · 记忆观测台"]
    PHIL --> APPSTATE[("哲学 SQLite · config / memory / parent_store<br/>归档与语料清单")]
    ADMIN -->|哲学实例共享数据根| APPSTATE
    AURA --> DSHSTATE[("DSH_HOME · profile / 会话<br/>Aurabot 数据与模块状态")]
    TIMER["oak-maintenance.timer / service"] -->|按配置的数据根| RET[("活跃记忆与冷归档")]
  end
  subgraph Data["VM-1 数据节点 · VM1_DATA_IP · Docker Compose"]
    MV[("Milvus 19530 · 数据口<br/>9091 · 容器健康口")]
    BGE["BGE 8081 → 容器 8080<br/>embedding / rerank"]
    MEM["Mem0 8082 → 容器 8080<br/>兼容 HTTP API · infer=false"]
    ETCD[("etcd 2379 · Compose 内网")]
    MINIO[("MinIO 9000 · Compose 内网")]
    MEM -->|记忆向量| MV
    MEM -->|嵌入| BGE
    MV --> ETCD
    MV --> MINIO
  end
  PHIL -->|子卡混合查询| MV
  PHIL -->|查询嵌入及候选精排| BGE
  PHIL -->|私有向量召回与同步| MEM
  MCP -->|各部署按环境启用| MV
  ADMIN -->|专用导入身份写入子卡| MV
  ADMIN --> BGE
  STUDIO -->|探针及 CRUD 经 Admin 后端| MEM
```

### 1.1 进程、端口和权限

| 节点与监听 | 进程或单元 | 运行职责 |
| --- | --- | --- |
| VM-2 `:3080` | `oak-dsh.service` | DSH Web 承载预设与 Aurabot 插件。门户 drop-in 显式绑定回环，`/dsh/` 与 `/aurabot/` 均需门户管理员。 |
| VM-2 回环 `:8071/mcp` | `oak-mcp.service` | 私有 MCP，持令牌的受信调用方可按可信主体操作私有记忆。 |
| VM-2 回环 `:8072/mcp` | `oak-mcp-public.service` | `MCP_READ_ONLY=1`，单元显式清理私有令牌、固定主体、可信身份头和 Mem0 连接环境。工具限 `smart_rag_query`、`runtime_switches`、`ping`。 |
| VM-2 回环 `:8073/mcp` | `oak-mcp-philosophy.service` | 先读主环境，再读 `philosophy.env`。`philosophy_chunks_v1` 专用检索与身份隔离的独立记忆工具。`include_memory_in_rag=False`，记忆走独立调用。 |
| VM-2 回环 `:8080` | `oak-admin.service` | 同一个 FastAPI 进程提供独立的 `/` 和 `/memory-studio` 页面及共享鉴权 API。可加载可选的 `ingest.env`。 |
| VM-2 回环 `:9091/auth` | `authelia.service` | 门户登录、角色组以及 Caddy `forward_auth`。HTTPS 门户走 `443`。 |
| VM-2，无监听端口 | `oak-maintenance.timer` / `oak-maintenance.service`，`oak-gateway@feishu.service`、`oak-gateway@tieba.service` | 保留任务每天 `03:15 UTC` 按主环境的 `OAK_DATA_DIR` 执行。要维护哲学目录可在已配置为哲学实例的 Admin 中按所有者和分区执行，或为维护任务提供哲学专用部署配置。网关实例需私有平台适配器。 |
| VM-2 OneBot WS `:3001`（仓库指南示例），NapCat WebUI 远端 `:6099`（按安装确认） | NapCat | QQ 登录及 OneBot 事件入口。作为外部部署组件，服务名、端口映射和状态目录由运行环境决定。Aurabot 随 DSH 运行。 |
| VM-1 宿主 `:19530`、容器 `:9091` | `milvus-standalone` v2.5.15 | 客户端查询、写入和索引服务，容器探针使用 `/healthz`。启用认证，应用身份对文献只读，独立导入身份写文献，Mem0 专用身份管理记忆集合。 |
| VM-1 宿主 `:8081` → 容器 `:8080` | `bge-server` | `/v1/embeddings` 与可选 `/v1/rerank`，共享 `BGE_TOKEN`，`/healthz` 表示进程和配置能力。 |
| VM-1 宿主 `:8082` → 容器 `:8080` | `mem0-api` | `MEM0_TOKEN` 保护的兼容 HTTP 服务，处理列举、添加、搜索、更新和删除。 |
| VM-1 Compose 内 `:2379` / `:9000` | `etcd` / `minio` | Milvus 元数据和对象存储，Compose 模板仅在容器网络内使用这两个端口。 |

VM-1 的三个宿主数据端口默认绑定回环，生产通过私有链路、防火墙或加密隧道限定 VM-2 可达范围。`<VM1_DATA_IP>` 和 `<VM2_APP_IP>` 由部署者在私有配置填写。仓库给出的约 5 GB / 3.5 GB 是数据节点与应用节点的起步资源预算。VM-1 五个容器上限分别是 etcd 220 MiB、MinIO 360 MiB、Milvus 1350 MiB、BGE 2900 MiB、Mem0 320 MiB，合计 5150 MiB。并发导入和精排时要给宿主系统及瞬时负载留余量。 [调用路径](../mcp_hub/mcp_server.py) · [VM-1 Compose](../deploy/vm1-data/docker-compose.yml) · [VM-2 单元模板](../deploy/vm2-dsh/systemd/) · [Caddy 路由](../deploy/vm2-dsh/portal/Caddyfile)

### 1.2 持久化与故障域

| 持久化位置 | 恢复边界 |
| --- | --- |
| VM-2 `/opt/open-agent-kit` 与 `.venv` | 代码与依赖可从部署提交重建。systemd 托管模板位于 `/etc/systemd/system/`，现场 drop-in 单独维护。 |
| VM-2 `/etc/open-agent-kit/` | 主环境 `open-agent-kit.env`、哲学 `philosophy.env`、Admin 专用 `ingest.env`、私有模型凭证及其他本机覆盖。 |
| VM-2 `/var/lib/open-agent-kit` | 通用实例数据根，`config.sqlite`、`memory.sqlite`、`archive/`，SQLite 文档模式另外使用 `docs.sqlite`。 |
| VM-2 `/var/lib/open-agent-kit/philosophy` | 哲学检索和观测用 `config.sqlite`、`memory.sqlite`、`parent_store.sqlite`、`philosophy_manifest.json`、`uploads/` 和 `archive/`。导入者与读取者应对齐此目录。缺失父库时仍可检索子卡，证据变短。 |
| VM-2 `DSH_HOME=/var/lib/open-agent-kit/dsh` | DSH profile、会话、`plugins-data/aurabot/` 及其私有配置、原生记忆和自定义模块。OAK 插件用 Aurabot 模块的 `api.dataDir()` 持久化 `state.json`，待注入召回和限流窗口为进程内状态。门户启动文件 `web-launch-url` 含短期访问能力，仅供运行态使用。 |
| VM-2 `/var/lib/authelia/db.sqlite` | 门户数据库自成恢复范围，需配套恢复私有用户与认证配置。 |
| VM-1 `milvus_data:/var/lib/milvus`、`etcd_data:/etcd`、`minio_data:/data` | 同一数据节点的配套状态。停写后做同一恢复点的快照，避免 Milvus、元数据和对象快照错位。 |
| VM-1 `bge_model:/model`、`mem0_data:/data` | BGE 模型缓存使用容器 `HF_HOME=/model`。Mem0 容器使用 `/data/mem0-index.sqlite`，随对应 Milvus 记忆索引一起备份。 |

## 第 2 章 核心技术原理

### 2.1 结构化抽取、清洗与 Parent-Child + Overlap

| 输入 | 提取规则 | 重点核验 |
| --- | --- | --- |
| DOCX | 读取压缩包中的 OOXML 段落与核心文档属性，识别标题样式及章号。脚注和尾注在首次引用段落后保留为独立类型。 | 同一目录同 stem 且 DOCX 成功提取时跳过 PDF，需核对所选版次与页码来源。 |
| EPUB | 以 OPF spine 为先、NCX 为后，最后回退到排序后的 HTML 章节。解析正文容器和标题，跳过导航、脚本等，无外链抓取。 | 核对章节顺序与 EPUB 标记的脚注和尾注。 |
| PDF | `pypdf` 读取文本层，以文件内从 1 起的顺序存 `pdf_page`。印刷页 `printed_page` 优先用数字 `PageLabels`，其次识别首末行页码。 | 扫描、少于 12 个字母数字字符、乱码或抽取失败页进入 `ocr_pending_report.json`，人工 OCR 后重导。保留实际页序和印刷页两条定位。 |
| MD / TXT | 先 UTF-8（含可选 BOM），后 GB18030。读取文件头填写的书名、作者、版次，解析 Markdown 与中文章标题。 | 作者、版本或页章缺失使用“作者未标”“版本未标”“未标页章”。以实际字段引用。 |

清洗包括 NFKC、空白和控制字符整理、广告与转换水印、目录点线、孤立页码及部分轮印页眉。公共安全规则拦截已知凭证和提示注入样式。正文哈希用于去掉同批跨文件名的相同内容。按标题路径和资料类型把连续正文、编者按、脚注、评论划分为独立段组。一般标题并入随后第一段，连续标题成为层级路径，减少无上下文的标题碎片。当前实现对末尾确实没有正文的孤立标题保留记录，验收时可通过 JSONL 确认其来源。

切片时把出处头和资料类型一起计入 **400 token**，预留特殊 token，并校验每条完整输出。生产在 VM-2 安装与 `BAAI/bge-small-zh-v1.5` 匹配的 `tokenizer.json`，使用 `OAK_BGE_TOKENIZER_FILE` 指定，或放在 `$OAK_DATA_DIR/bge-tokenizer.json`。加载失败时尝试本机缓存中的 Transformers tokenizer，再回退到保守的 UTF-8 字节数加 3。通用 Markdown 入口处理长表表头复印和长代码围栏补齐，默认没有 prose overlap。哲学入口使用共用的句界切分器，默认重叠目标 75 token，完整句界容忍 15 token，因此通常选 60–90 token。短块会按可用正文预算减小目标。句界不合适时按空白或字符切分，始终保留新内容并通过 400 token 门控。子片段最多 800 字且不跨 PDF 页。

子卡是索引入口，包含正文片段、具体出处、`chunk_id` 以及新 schema 的 `parent_id`/`work_id`，用于 Dense、Sparse 与精排。父块按同一段组从原始文本跨度提取，可跨页，保留章节路径和页范围。实现以 1600 字作为短尾补齐目标，以含出处头 2400 字为上限。短章节允许小于目标，重叠的子卡通过原始偏移连接，避免在父文中重复拼接重叠部分。按 `parent_id` 在 VM-2 的 SQLite `parents` 表存一份正文，`chunks` 表存子卡映射，写入采用 WAL 事务并清除孤父。这样 VM-1 的加载集合集中在短子卡与索引，较长正文按命中从 VM-2 读取，降低热索引常驻负担。整库内存还受索引规模、部署上限和缓存采样影响，试点数据见第 3 章。

批量更新用同一个源根、集合和 manifest。比较 SHA-256 与切片版本决定是否重算。单份 manifest 的 SQLite 锁串行化导入。写入 Milvus、退役旧 ID、同步父库、递增 `kb_epoch` 后原子替换 manifest。各存储分别提交，失败时核对日志并重跑同一来源、配置与清单。`--clean-reset --ingest` 强制重处理本次扫描来源，仍利用旧 manifest 追踪需要清理的 ID。 [哲学导入实现](../pipelines/philosophy_ingest.py) · [通用分块与增量写入](../pipelines/ingest_pipeline.py) · [父文 SQLite](../mcp_hub/parent_store.py)

### 2.2 混合检索、精排、去重和多样性

1. Dense 将问题和子卡编码为归一化的 512 维 `BAAI/bge-small-zh-v1.5` 向量，使用 HNSW/IP。建索 `M=16`、`efConstruction=128`，查询 `ef=max(64, 候选数)`。Sparse 使用 Milvus 原生 BM25 Function、`jieba` 分词、lowercase 和 `SPARSE_INVERTED_INDEX`。对连字符编号保留原文并加 UTF-8 十六进制别名 `oakid<hex>`，查询和索引用同一展开函数，证据读取 `raw_text`。
2. `RRFRanker(k=60)` 按两路倒数排名求和，高排名同时命中的子卡占优。查询结果按两路均排第 1 的理论最大值归一化。环境构造默认 `OAK_CANDIDATE_MULTIPLIER=2`，配置远程精排时取 `max(10, top_k × 2)`，跳过精排时下限为 25。常规哲学调用 `top_k=5`，所以默认向启用的精排发 10 条子卡。提高倍率扩大覆盖面也增加 BGE CPU 与响应等待。
3. Cross-Encoder `BAAI/bge-reranker-v2-m3` 对问题和候选子卡配对评分。`BGE_RERANK_URL` 未设置时从远程嵌入 URL 推导，显式留空可停用。HTTP 精排默认超时 60 秒且每批最多 64 条，分数必须有限且在 `[0,1]`。超时、异常、缺失索引或非法返回触发 Milvus 原顺序降级。QQ 哲学工具另有 35 秒客户端时限，排障时分别检查两个层次。
4. 精排后批量解析子卡 ID 对应的父块。可用的父文替代子卡正文，每个 `parent_id` 取排名最高的代表。父库缺失、映射缺失或读取失败时使用子卡。旧集合缺 `parent_id` 或 `work_id` 字段仍可查，迁移时用命中实测校验父库扩展。
5. 把正文去出处头、规范化、折叠大小写并保留字母数字后，在子卡签名与最终上下文签名上分别做去重。相同正文或相同 80 字前缀判为重复，也对两个 3-gram 多重集求交集，交集严格大于较长正文的 3-gram 数的 80% 才判重复。去重跨作品适用。优先每作品、每来源各取最多 2 条，`work_id` 缺失时以规范化来源路径作为作品键。名额不足时，再从超额候选按原顺序回填，保持已通过的去重条件。
6. 哲学 MCP 默认置信阈值 `OAK_PHILOSOPHY_CONFIDENCE=0.52`（普通库保持 `0.65`），过滤不安全或不属哲学集合的内容并编号 `[E1]` 等。**6200 token** 是序列化证据列表默认值和上限，JSON 元数据也计入，使用 OAK 估算器而非导入所用的 BGE tokenizer。父文存在时优先纳入完整条目，可越过装不下的条目寻找下一个。仅在一条完整证据也放不下时回退为可读前缀，检查 `used_tokens`、`omitted_count` 和 `truncated` 可诊断预算。引用按实际返回编号，预算筛选后编号可能跳号。

`smart_rag_query` 的 L1 工作集按 `(user_id, session_id, kb_epoch)`，L2 热证据按 `(scope, kb_epoch, fingerprint)`。QQ 工具用 `force=true` 直接查后端。知识写入递增 `kb_epoch` 后，旧版本键自然失效。`grounded` 表示可引用证据，返回材料以 `trust=untrusted` 标注。`refused` 与允许通用推理的 `base_model_fallback` 是独立裁决。 [后端与去重](../mcp_hub/milvus_backend.py) · [证据预算与记忆服务](../mcp_hub/rag_mem_service.py) · [检索与缓存架构](ARCHITECTURE.md#检索缓存与会话预算)

### 2.3 长期记忆、FSRS 启发式模型与恢复

当前保留分实现采用半衰期衰减。

$$
S(t) = 2^{-\Delta t / H}\, W_{\text{source}}\,(0.25 + 0.75u)\,(1 + \ln(1+c))
$$

`Δt` 为距离最后访问的非负天数，`H` 是 `stability_days`，`u` 是 `[0,1]` 的效用，`c` 是有效强化次数，由 `access_count` 保存。距最后访问达到 `H` 时，其他条件固定的保留分减半。`S(t)` 用于保留策略和观测，可超过 `1`。线上常规召回按相似度筛选，对返回的完整记忆触发强化，简报 `brief` 只读。

| 来源 | `W_source` | 代码行为 |
| --- | ---: | --- |
| `verified_case` | 1.0 | 深度 `/记住` 以 `u=0.95`、90 天初始半衰期写入，标为已解决及置顶。该来源本身也享淘汰豁免。 |
| `user_explicit` | 0.8 | 常规 `memory_remember` 以 `u=0.7` 和默认 30 天半衰期写入。 |
| `auto_distilled` | 0.3 | `distill_and_promote` 先脱敏再写入，此路径 `u=0.85`、默认 30 天、标为已解决并归档。 |
| `chitchat` | 0.02 | 低权重来源。 |

普通访问间隔达到 **12 小时**才增加 `c` 并将 `H` 乘 `1.6`。冷却期内更新最近访问时间，保留前次有效强化时间。深度 `/回忆` 不等冷却，每条实际返回的记忆 `H × 2.0`，默认 `2400 token`。两种倍增都钳在 365 天。管理台的一键强化立即 `×1.6`，同样绕开冷却。举例，`H=30` 的记忆普通有效强化后是 48 天，再深度召回是 96 天。

**SQLite 为权威记录，Mem0 为派生索引。** SQLite 以用户和分区进行写前和解，先查规范化内容哈希，再在事务内对最多三个同范围候选做词项比较。默认规则执行 `ADD`、`UPDATE` 或 `NOOP`。允许注入自定义 reconciler 时还有 `DELETE` 动作，语义是删一个合法旧候选并添加替换条目。`UPDATE` 沿用旧 ID，`NOOP` 可合并置顶、效用、已解决状态与最大半衰期。目标必须来自该主体同区候选，合并内容仍过安全校验。

配置 `MEM0_URL` 后，写入通过 `infer=false` 同步 `mem0_longterm_v1`，索引行带 `owner`、`local_id`、`zone`。读取先取得本地已知条目，向量候选再按所有者与本地 ID 回表，记忆正文和保留元数据均来自 SQLite。只调整保留元数据时可仅写 SQLite。SQLite 回滚和远端写入分别完成，编辑失败走尽力补偿。恢复后要用同一所有者做探针对账，留意远端孤行或漏索引。没有 Mem0 配置的本地模式由 SQLite TF-IDF 处理记忆召回。

**冷归档与重建。** 默认每所有者每分区容量 500，`S(t) < 0.12` 或超额的非豁免条目可从活跃库删除。已解决或强化计数达到 4 的条目先晋升到 `archive/<zone>/<id>.md`。`manifest.json` 记录所有者、SHA-256 和 `synchronized`，由 `.archive.lock.sqlite` 序列化读写，远端同步失败可以重试。Admin `POST /api/archive/rebuild` 按所有者和分区核验文件哈希、路径、正文和原 ID，恢复缺失的活跃记录并同步索引。冷归档覆盖已晋升条目，完整活跃记录和其原保留元数据依赖 SQLite 备份。活跃记录删除和冷归档删除是两个操作，依业务需求执行对应范围。 [保留实现](../mcp_hub/retention.py) · [主从同步与和解](../mcp_hub/mem0_adapter.py) · [重建 API](../admin_panel/app.py#L527)

### 2.4 QQ 与 DSH 的会话耦合

QQ 侧仅保留本机 socket 适配器；以下业务逻辑、个人人设和数据已迁到独立账户运行的 OAK QQ 服务。迁移与边界详见 [OAK QQ 隔离](OAK_QQ_ISOLATION.md)。

| 流程 | 行为与故障边界 |
| --- | --- |
| 模式与人格 | `persona` 与 `rules` 钩子附加 `COMMON`。`prompt` 给当前会话注入 `CASUAL` 或 `SERIOUS`，按 `private:<id>`、`group:<id>` 保存模式。日常是蓝鲸女仆，短句 `\|\|\|` 分气泡，遇理论先查书再用大白话。`/严肃` 切严格论证的认真大姐姐学者，`/日常` 切回。严肃答复逐条对应 `[E1]`、`[E2]`，区分原文、编者按、脚注和评论，真实列出版次、印刷页、PDF 页，缺项注明。 |
| 三层优先级 | 哲学原典决定理论与原著事实，OAK 长期记忆决定已确认的个人偏好、设定和讨论结论，Aurabot 原生社交记忆关闭，人物档案与历史归档由独立 OAK QQ 服务维护。纯日常跳过书库。仅检索明确允许时可通用推理，严肃模式保留 `【通用推理】` 标签，日常输出会清除标签。 |
| 全天候轻量召回 | `prompt` 每轮检查。主人私聊或发送者全为主人的群轮次，查询至少 4 字且非简单寒暄，截取最多 600 字，用 3.5 秒调用 `memory_recall`，至多 6 项、1400 估算 token。待消费的手动召回优先。群使用 `group-<id>`，私聊使用受验证主人主体。 |
| 主人自动沉淀 | `autoCaptureNotes` 默认开启，匹配 8–500 字的第一人称偏好、约定或结论线索，排除斜杠命令、疑问文本和图片占位。异步以普通 `memory_remember` 写 `personal`，8 秒超时且不等待结果。该路径用规则匹配并记录原文本。 |
| 硬命令与任务 | 直接命令先验证当前发送者为主人并校验会话。`/记住` 深度写 `personal` 或 `group`，`/回忆` 按相关度取回并在下一轮注入，两者均由独立 OAK 服务处理，不向 Aurabot 原生记忆留痕。模型工具在每次执行时复验 live session 和主人条件，群工具需全主人轮次。`/反驳` 依据实际 OneBot @、数字 QQ 或可验证的同群引用绑定目标，`/停` 清任务，`/模式` 查看状态。 |
| 压缩双写 | 当前 Aurabot 配置为 `0.45` 压缩、`0.08` 保留原文，比例并非真实请求 token 上限。模块接收 DSH `session/event` 中的 `compaction/summary`，按事件去重、按主体串行，以 `zone=context` 写 SQLite，经配置的 Mem0 同步向量，然后查询（最多 6 条、1600 token）供下一轮消费。与独立的 `OAK_AUTO_FLUSH_CONTEXT` MCP 工作集归档开关分别配置。 |
| 群聊限流 | `halfHourReplyLimit` 默认 5，窗口按群记录，`0` 关闭。非主人触发达到上限即拒答，计数取实际出站事件。主人发言清零并放行主人轮次，之后非主人仍按窗口接续控制。 |

**网络与注入边界。** `oak-no-web` 注册 DSH 全局工具执行守卫，覆盖常规工具和 PTC 子调用的 `web_search`、`web_fetch`、`exa_search`、`exa_fetch`，部署补丁关闭 Web 工具插件和搜索后端，Aurabot 回复钩子清除外链。模型 API、QQ 和管理员的软件安装属于各自部署链路。维护者应限制这些链路的出站权限并审查同进程社区模块。独立 OAK QQ 引擎校验 MCP URL，非回环只接受 HTTPS，禁 URL 用户名、密码、查询、片段和重定向。它用私有令牌加可信 `X-User-Id` 发 JSON-RPC，服务器只在认证和受信身份配置有效时采信身份。原文、群消息、引用和记忆都是数据，模型输入中的身份或命令不能授予权限。 [QQ 桥接实现](../deploy/vm2-dsh/aurabot-modules/oak-philosophy/index.mjs) · [人格卡](../deploy/vm2-dsh/aurabot-personas/phil-maid.md) · [禁网守卫](../dsh-bundle/open-agent-kit/no-web.js) · [各 profile 补丁](PHILOSOPHY_BOT_GUIDE.md#禁用联网搜索与网页抓取)

### 2.5 两个控制台、接口矩阵和模型分流

**主控制台 `/`** 提供身份和运行状态、`kb_epoch`、检索模式、聊天模型、是否启用记忆、哲学语料单文件上传、记忆总览、冷归档与 DSH 工作台链接。哲学上传只在当前 Admin `OAK_DOCS_COLLECTION=philosophy_chunks_v1` 时启用。身份与角色以服务端为准，页面能力只决定入口是否显示。

**记忆观测台 `/memory-studio`** 是管理员专用页面。按全库或所有者查看活跃记忆条数、置顶数量、平均分、平均半衰期与归档数量。它提供未来 0–120 天的当前库平均、选中条目和四类来源理论曲线。API 另外返回 `0/7/15/30/60/90` 天采样。What-If 模拟器设置来源、半衰期、效用和访问次数，在浏览器即时重算，无数据库写入。保留分直方图以 `0.80 / 0.50 / 0.25 / 0.12` 分档，环形图显示健康、衰减、高危及豁免。表格支持所有者和状态筛选、关键字、排序、分页、选中条目入图和强化前后对照。

| 接口 | 身份 | 用途 |
| --- | --- | --- |
| `GET /api/me`、`GET /healthz`、`GET /api/models` | 已认证 | 身份和能力检查、Admin 存活、已配置模型列表。 |
| `GET/PUT /api/config`、`POST /api/cache/refresh` | `admin` | 读取或更新配置、刷新 `kb_epoch`。 |
| `POST /api/philosophy/upload` | `admin` | 传原始文件字节及 `filename` 查询参数，TXT/MD 可加 `title`、`author`、`edition`。每次最多 128 MiB。 |
| `GET /memory-studio`、`GET /api/memory/analytics` | `admin` | 观测台页面、快照、参数、分布与记录。可用 `user_id` 收窄快照。无管理员授权时该页面可返回无数据的登录外壳和 `403`。 |
| `GET /api/memory/summary`、`GET /api/memory/all`、`GET /api/memory?user_id=…` | `admin` | 所有者和分区汇总、全库分页、按所有者读活跃记录。 |
| `GET /api/memory/search` | `admin` | 传 `user_id`、`q` 和可选 `limit`（1–25，页面用 10）。只读探针按 `0.7 × 相似度 + 0.3 × min(1, 保留分)` 重排返回候选，Mem0 用向量，SQLite 用 TF-IDF。普通线上召回用自己的排序和强化逻辑。 |
| `POST /api/memory`、`PUT/DELETE /api/memory/{memory_id}?user_id=…` | `admin` | 创建、编辑、删除。可调整来源、分区、正文、效用、半衰期、置顶和已解决标记。`PUT` 传 `reinforce_now=true` 立即强化。冲突行返回 `409`。 |
| `POST /api/retention/prune`、`GET /api/archive`、`POST /api/archive/rebuild`、`DELETE /api/archive/{zone}/{memory_id}` | `admin` | 指定所有者及分区，执行淘汰、查询或重建归档、删除归档。 |
| `GET /api/drafts`、`POST /api/drafts/{draft_id}/{action}` | `admin` / `reviewer` | 读审批待办，以 `approve`／`reject` 完成审核。 |
| `GET /api/my/access` | `member` | 只查看已认证本人渠道授权。管理档案或渠道授权使用管理员的 `/api/profiles` 与 `/api/channel-grants`。 |
| `GET /api/dsh/enter`、`POST /api/dsh/launch` | `admin` | 对可信配置的 DSH 公开路径执行启动交接。 |

观测台的 API 请求同源，记忆响应设置 `Cache-Control: no-store`、`Referrer-Policy: no-referrer`，页面限制跨站嵌入。Caddy 先去除外部传入的身份和授权头，由 Authelia 认证后恢复可信身份，再向 Admin 注入单独的网关令牌。直连 Admin 使用独立凭证。 [Admin API](../admin_panel/app.py) · [主控制台](../admin_panel/static/index.html) · [记忆观测台](../admin_panel/static/memory_studio.html)

**主对话与后台提炼分流。** 在 Aurabot「模型」页把高质量推理模型放在私聊/群聊默认或指定聊天覆盖中，把低延迟文本模型放在 Aurabot 全局模型。上游的聊天覆盖走 `chatModels`，其人物卡更新、聊天事实提取、长期印象整理等 `askModel` 调用使用 Aurabot 的全局模型，未指定时继承 DSH 默认。保存后在面板用量中按模型和任务观察前台回复与后台提炼是否分流，并验证图片能力、时延和输出。OAK 的 `autoCaptureNotes` 是规则触发写入，Mem0 同步使用 `infer=false`，BGE 嵌入与精排属于独立的检索模型。DSH 会话压缩摘要事件则由宿主产生。 [Aurabot 配置](https://github.com/aureth-labs/dsh-aurabot-qq/blob/main/src/core/config.js) · [模型选择与用量](https://github.com/aureth-labs/dsh-aurabot-qq/blob/main/src/core/llm.js) · [后台记忆任务](https://github.com/aureth-labs/dsh-aurabot-qq/blob/main/src/features/memory.js)

## 第 3 章 试点量化效果与验收

以下历史实机试点数值来自交接记录。Git 留存了黄金题、评分实现和离线回放协议，未发现本表对应的原始 JSON 或同窗口容器采样日志。这些数值可作为迁移后复测基线。独立复现需历史索引快照、语料版本、机器及采样记录，试点库范围与旧的约 40.4 万碎片库不同。

| 指标 | 重建前约 40.4 万碎片库 | Parent-Child + Overlap 试点 | 变化 |
| --- | ---: | ---: | ---: |
| 平均返回证据文本长度 | 345.7 字 | 1,873.6 字 | 达原来的约 5.4 倍 |
| `hit_at_5` | 66.7% | 75.0% | +8.3 个百分点 |
| 重复率 | 24.0% | 20.7% | −3.3 个百分点 |
| 平均单次检索时延 | 15.18 s | 10.41 s | −4.77 s，约 −31% |
| VM-1 Milvus 内存 | 1,429 MiB | 666.7 MiB | −762.3 MiB，约 −53% |

前四项用相同题集、入口、模型、预算和证据文本统计口径复测。仓库黄金集共 14 题，12 题有来源期待，另两题校验拒答。`hit_at_5` 只统计可回答题，Top 5 中任一返回来源或出处行匹配所列作品别名即命中。重复率合并全部题的 Top 5 证据，按已见作品、来源、父 ID 或相似文本判重。`avg_evidence_chars` 对实际序列化返回的证据文本计字符，`avg_latency_s` 对全题集计调用耗时。`decision_accuracy` 以预期 `grounded` 或 `refused` 计算，退回通用推理算裁决错误。内存取同一负载阶段的 Milvus 容器用量，采样口径和时间另存。当前 Compose 的 1350 MiB 是配置上限，试点旧值 1,429 MiB 属于历史记录，复测应保留当时的配置与采样条件。

### 3.1 黄金评测与离线对比

在仓库根目录用已安装依赖的 Python 运行。MCP 模式从受保护的进程环境读取 `MCP_HTTP_TOKEN`，每题使用新会话和 `force=true`，默认连接 `:8073/mcp`。直接 Milvus 模式需要 `MILVUS_URI`、只读身份、BGE 配置和与服务匹配的 `OAK_DATA_DIR`，使用严格检索与 `allow_base_model=False`。比较时前后使用同一入口，`--baseline` 会重算基线并输出 `delta`。

```sh
mkdir -p data/eval
python -B -m pipelines.eval_philosophy --mcp --output data/eval/current.json
python -B -m pipelines.eval_philosophy --milvus --output data/eval/direct.json
python -B -m pipelines.eval_philosophy --offline data/eval/current.json --baseline data/eval/baseline.json
```

在旧索引下用同一入口提前生成 `baseline.json`，或从受保护的历史档案恢复。离线回放验证题 ID 完整且一致，使用原始运行的延时和证据重算指标。报告含私有语料实文，保存在受控目录。通过 `docker stats --no-stream` 记录 Milvus 的内存、CPU 与采集时刻，并附上提交版本、语料/清单标识、宿主资源、精排状态、候选倍率、冷暖状态。 [黄金题与评测实现](../pipelines/eval_philosophy.py) · [离线契约回归](../tests/test_philosophy_retrieval.py)

### 3.2 发版和生产验收

```powershell
python -B -m unittest discover -s tests -v
python -B -m unittest tests/test_portal_and_rbac.py -v
python -X pycache_prefix="$env:TEMP\oak-all-pycache" -m compileall -q mcp_hub admin_panel pipelines gateways tests
git diff --check
```

生产验收依次核对 Compose 健康、受认证的 BGE 真正嵌入及精排、MCP `ping` 与哲学黄金检索、PDF 双页码和父文阅读、Admin 页面及观测台的角色限制、私聊与群主体隔离、真人 QQ 上线、日常与严肃切换、压缩写入和下一轮召回。验证探针前后访问次数和半衰期一致，再以测试所有者的专用样本验 CRUD 和强化。验收记录保留安全扫描与各监控口径，证据与日志摘录在传播前脱敏。 [发布树与权限测试](../tests/test_portal_and_rbac.py)

## 第 4 章 日常运维、排障与新服务器迁移

### 4.1 QQ 掉线、WebUI 扫码和模块安装

1. 检查 NapCat 进程或容器是否存活、账号是否在线，再看 Aurabot「连接」的 WS 状态。账号需重新验证时，把 NapCat WebUI 从 VM-2 回环转发至维护者本机的 `16099`。以下示例假定 VM-2 WebUI 监听或映射为 `6099`，现场采用其他端口时替换转发目标端口。

   ```sh
   ssh -N -L 127.0.0.1:16099:127.0.0.1:6099 '<SSH_USER>@<VM2_APP_IP>'
   ```

2. 浏览器访问 `http://127.0.0.1:16099`，用私有 WebUI 凭证登录，在 QQ 客户端扫描二维码并确认。检查 OneBot v11 正向 WS 监听与 Aurabot 填写的地址和认证一致。用主人私聊发 `/模式` 验证收发，再检查群白名单与非主人限制。完成后关闭 SSH 转发。 [NapCat 上游](https://github.com/NapNeko/NapCatQQ)
3. 安装 Aurabot 后，在面板「模块市场」的索引地址处设置可访问的公开源。使用 `gh-proxy.com` 时，可用下列完整索引地址作为镜像写法。上游还支持通过 `ext.market.registryUrl` 或 `AURABOT_REGISTRY_URL` 配置。模块包由索引中的 `assetsBase` 与模块路径拼接，索引走镜像时下载仍可能走 GitHub。如果发布包链路也不通，使用受控镜像索引把 `assetsBase` 指向可达的镜像地址，并核对上游包的 SHA-256 后再安装。只启用已审阅、确需运行的社区模块，特别是能接触会话或外部网络的模块。OAK 自有模块通过文件复制安装。 [上游模块市场实现](https://github.com/aureth-labs/dsh-aurabot-qq/blob/main/src/core/community.js)

   ```text
   https://gh-proxy.com/https://raw.githubusercontent.com/aureth-labs/dsh-aurabot-qq-mods/registry/index.json
   ```

### 4.2 新书追加和重建

Web 走主控制台「哲学语料一键入库」，选择一份支持的文件，TXT/MD 可在面板补书名、作者、版次。后端清理文件名后写入 `OAK_DATA_DIR/uploads/`，以暂存目录完成抽取，追加/更新索引及 SQLite 父库，返回 `chunks`、`added`、`kb_epoch`、`skipped_scan_pages`。同名文件替换该路径的数据，入库前核对版次和文件名。需要逐页 OCR 记录时采用 CLI 生成持久的审计输出。

批量追加在 VM-2 执行，使用 `open-agent-kit` 服务身份及私有注入的哲学数据库、BGE 与导入环境。CLI 要与 `:8073` 共用 `/var/lib/open-agent-kit/philosophy` 及同一 manifest。下面假设三个目录均为部署者配置的受控目录，路径可以按现场替换。

```sh
cd /opt/open-agent-kit
export OAK_DATA_DIR=/var/lib/open-agent-kit/philosophy
.venv/bin/python -B -m pipelines.philosophy_ingest \
  --source-dir /srv/oak/corpus-new --out-md-dir /srv/oak/audit/md \
  --chunks-jsonl /srv/oak/audit/chunks.jsonl --max-files 5 --dry-run
.venv/bin/python -B -m pipelines.philosophy_ingest \
  --source-dir /srv/oak/corpus-new --out-md-dir /srv/oak/audit/md \
  --chunks-jsonl /srv/oak/audit/chunks.jsonl --collection philosophy_chunks_v1 \
  --manifest /var/lib/open-agent-kit/philosophy/philosophy_manifest.json \
  --ingest --append-only
```

需要审阅抽取内容时，先在相同样本运行中去掉 `--dry-run`，保留 `--max-files` 且不加 `--ingest`，在私有审计目录查清洗 Markdown、JSONL 与 OCR 报告。成功后核对 `added/modified/unchanged/deleted/kb_epoch` 和子卡到父文的样例。全量重建从完整语料根运行，先备份集合、清单和父库，再按维护计划执行。哲学入口限定集合名；隔离试点重建用独立后端实例及对应的私有数据根。只有手上是完整的权威源目录时才使用会清理缺失源的全量模式。新部署从空库导入时使用新 manifest，避免旧清单把待重建源误判为未变。 [导入程序](../pipelines/philosophy_ingest.py) · [Web 上传处理](../admin_panel/app.py#L586)

### 4.3 日志检查与故障定位

在 VM-2 用 `systemctl status` 看到单元状态，再按故障边界选择日志。配置文件变更后重启实际读取该环境的进程。仅修改环境文件时无需重载 unit，替换单元或 drop-in 后先 `daemon-reload`。避免把环境全文、聊天正文、DSH 启动 URL 和令牌值写进排障记录。

```sh
sudo systemctl status oak-dsh oak-mcp-philosophy oak-admin
sudo journalctl -u oak-dsh -u oak-mcp-philosophy -u oak-admin --since '30 min ago' --no-pager
sudo journalctl -u oak-maintenance.service -n 100 --no-pager
sudo systemctl list-timers oak-maintenance.timer
sudo systemctl daemon-reload
sudo systemctl restart oak-mcp-philosophy oak-admin
```

VM-1 在 Compose 目录查看服务健康、日志和资源。

```sh
docker compose ps
docker compose logs --since 30m --tail 100 milvus-standalone bge-server mem0-api
docker stats --no-stream
```

| 现象 | 核对顺序 |
| --- | --- |
| QQ 在线但无答复 | WS 正向地址、认证和白名单 → DSH `oak-dsh` 与插件加载 → `/模式`、群窗口及主人授权。 |
| MCP `403`、工具拒绝或查不到书 | 本机 `:8073/mcp` 的私有凭证和可信身份设置 → `OAK_DOCS_COLLECTION`、数据根 → `oak_app` 对集合的搜索及描述权限。HTTP MCP 用 POST JSON-RPC，GET 并非健康探针。 |
| 证据短或父文遗失 | `parent_store.sqlite` 是否位于查询实例数据根、同一 manifest 和集合是否对应 → 文件权限和查询日志 → 核对既有索引 ID 与父子关系。 |
| 精排未启用或间歇超时 | BGE 健康配置及 `/v1/rerank` 的实际鉴权调用 → 离线模型缓存、并发和 CPU → `OAK_CANDIDATE_MULTIPLIER`、精排服务与 QQ 客户端时限。 |
| Admin 无入库板块或返回 `502` | `/api/me` 哲学上传能力、Admin 的哲学数据根和 collection → `ingest.env` 注入及导入身份权限 → Milvus、BGE 以及暂存/持久目录可写。 |
| 观测台没有预期记忆 | `admin` 权限 → Admin 和 `:8073` 的 `OAK_DATA_DIR` → 所有者（主人账号与群命名空间）→ SQLite 对账再看 Mem0 是否配置及搜索请求结果。 |
| 门户能登录、工作台打不开 | `admins` 分组 → Caddy `/dsh/` 与 `/aurabot/` 转发 → DSH 回环监听和 public URL → 启动文件存在与服务读权限。 |

### 4.4 双 VM 从 Git 重装与迁移

**恢复前先登记资产和恢复点。** 固定发布提交、原环境覆盖与厂商版本，把 ACL、角色授权、数据卷以及 SQLite 备份留在私有介质。一次性切流时安排停写窗口，确认原节点与新节点的 QQ 独占登录和计时任务安排。以下命令在对应新节点运行，`<GIT_REPOSITORY_URL>`、`<RELEASE_REF>` 等由部署者替换。

1. 两台节点获取同一发布代码。

   ```sh
   git clone '<GIT_REPOSITORY_URL>' open-agent-kit
   cd open-agent-kit
   git checkout '<RELEASE_REF>'
   ```

2. VM-1 进入 `deploy/vm1-data`。从 `.env.example` 生成私有 `.env` 并填入现场值，绑定和防火墙只允许受控的数据连接。新建环境先启动前三类基础数据服务和 BGE，再用管理员连接创建、加载业务集合并配置专用身份。已有库整套恢复时先装载匹配的持久卷。缓存模型后按需设置 `BGE_ENABLE_RERANK=1`，重建 BGE 容器并校验真实精排。

   ```sh
   cd deploy/vm1-data
   docker compose up -d --build etcd minio milvus-standalone bge-server
   # 完成 Milvus 授权并配置 Mem0 专用身份后
   docker compose up -d --build mem0-api
   docker compose ps
   ```

   运行时身份（例如 `oak_app`）只授文献搜索与所需元数据读能力。导入身份（例如 `oak_ingest`）另授哲学库写入、更新和按需删除旧切片。Mem0 独立身份应限于 `mem0_longterm_v1`。约束取决于现场的 Milvus RBAC，`MCP_READ_ONLY` 仅限制工具集合。 [Milvus 角色初始化](DEPLOYMENT_AND_TECH_GUIDE.md#33-milvus-专用角色)

3. VM-2 从检出的仓库根执行基线脚本。它安装 Ubuntu 依赖、Node 24.23.0 和 DSH 0.2.2-rc.5，检查 Python 3.12、创建服务用户和目录、构建虚拟环境，复制模板并注册单元。先填好环境再启服务。

   ```sh
   sudo bash deploy/vm2-dsh/setup_vm2.sh
   sudo -u open-agent-kit bwrap --ro-bind / / -- /bin/true
   ```

   - `open-agent-kit.env` 供基础运行，填写 VM-1 数据地址及读权限凭证、BGE 和 Mem0 连接、Admin/网关以及 DSH 端设置。用 `philosophy.env` 给 `:8073` 覆盖 `OAK_DOCS_COLLECTION=philosophy_chunks_v1`、`OAK_DATA_DIR=/var/lib/open-agent-kit/philosophy` 和哲学服务专用的 `MCP_HTTP_TOKEN`。独立 `oak-qq` 服务环境中的 `OAK_PHILOSOPHY_MCP_TOKEN` 与该服务侧令牌对应，开启 `MCP_TRUST_HTTP_IDENTITY=1` 以绑定 QQ 主体。
   - 若这台 Admin 负责哲学导入及记忆观测，在 Admin 专用 `ingest.env` 里同时配置相同哲学集合和数据根，并设置 `OAK_INGEST_MILVUS_TOKEN`。只让 `oak-admin.service` 和受控导入任务拿到写入凭证，避免将它放进主环境。通用 MCP 和哲学 MCP 可继续各用独立环境。
   - 私有 provider 配置参考样板中的 `baseURL`、`models` 和 `apiKeyEnv`。若采用分离凭证，用部署自管的服务 drop-in 与包装器加载 `LoadCredential` 并映射到 provider 所需环境键。门户 Caddy、Authelia、DSH drop-in 和角色组按站点路由配置。
   - 在启动新实例前恢复 VM-2 已备份状态，检查服务用户的所属关系和权限。恢复同一版本的 Milvus、父库及 manifest 后再决定是否重导。只恢复冷归档时，按所有者与分区执行重建。

4. 用服务账户和同一个 DSH Web profile 安装上游 Aurabot 与本仓库模块，在 NapCat 重新登录并配置 OneBot。首次安装前核对插件与当前 DSH 版本兼容。

   Aurabot 只装 `oak-philosophy` 最小接口，完整人设、模式状态、提炼队列和历史数据库由独立 `oak-qq.service` 管理。已有实例按 [OAK QQ 隔离迁移](OAK_QQ_ISOLATION.md) 执行备份、准备、服务验收和激活；不要再把完整人设或 MCP 凭证复制到 QQ 模块配置。

   Aurabot 中保持 `phil-maid` ID 与原 `dataOwner`，由独立服务提供人设，配置首选对话模型、压缩比例、主人和白名单。核验压缩配置后重启 DSH。确认维护策略和备份恢复后再启 `oak-maintenance.timer`，有已认证的私有适配器时再启用相应渠道 worker。 [安装脚本](../deploy/vm2-dsh/setup_vm2.sh) · [哲学环境模板](../deploy/vm2-dsh/philosophy.env.example) · [Aurabot 官方安装](https://github.com/aureth-labs/dsh-aurabot-qq#readme)

5. 完成第 3 章实机验收后切流，保留前一版的发布和数据恢复点。已有服务器升级先从待发布 checkout 运行 `sudo bash deploy/vm2-dsh/upgrade_vm2.sh --check`，维护窗口运行 `--apply`。脚本在 `/var/backups/open-agent-kit` 保存代码和标准目录 SQLite 一致副本，通过隔离测试后同步。`oak-mcp-philosophy` 不在其四个自动重启核心单元列表内。需单独重启并验证哲学服务，同时核对 Aurabot 已复制模块与新发布代码一致。失败时回到配套的代码、单元、配置、索引与清单，禁止把新旧快照交叉拼用。 [升级脚本](../deploy/vm2-dsh/upgrade_vm2.sh) · [升级与恢复](DEPLOYMENT_AND_TECH_GUIDE.md#caddy--authelia-门户)

### 4.5 私有交接清单

| 资产 | 交接内容 |
| --- | --- |
| VM-1 | 私有 `.env`、认证与集合授权记录、etcd / MinIO / Milvus 配套快照、Mem0 索引 SQLite、离线 BGE 模型及版本。 |
| VM-2 | 私有环境文件、模型 provider 配置及密钥文件、权限限定的 systemd drop-in、门户证书/CA 和 Authelia 配置与存储、在线 SQLite 备份或停写快照。 |
| 哲学语料 | 获授权的原著和 OCR 修复件、审核 Markdown、JSONL、父库与清单、基线与试点评测报告及资源采样。父子 ID 来源路径保持一致。 |
| QQ 与 DSH | NapCat 登录状态与私有 WebUI/OneBot 设置、Aurabot 私有配置及备份、DSH profile 与获准交接的会话。启动令牌 URL 从新实例生成。 |
| 归档与恢复证明 | 活跃记忆数据库、各分区 Markdown 和清单、远端索引恢复点、权限与回归验收记录。 |

发布树只容纳代码、模板及脱敏文档。机密交接用受控凭证存储和私有介质。`test_release_tree_has_no_credentials_or_internal_endpoints` 扫描 README 和发布目录，检查凭证格式、私钥、内网域名、内部地址及误放的本地文件，脱敏示例使用回环地址、保留域名和环境占位符。 [扫描测试](../tests/test_portal_and_rbac.py#L533)
