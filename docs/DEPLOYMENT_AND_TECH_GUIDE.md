# Open Agent Kit 技术架构解析与部署指南

> **2026-12-23 更新提示（Git `main`：`2b4ab93`）**：最新 **统一 Profile 化全量 Docker 编排**（默认 5 核心容器，可选 `vector`/`qq`/`tieba`/`portal`）、**4 容器生产架构 + 统一 API 网关（`oak_gateway`）** 请优先参阅 [PRODUCTION_PIPELINE_AND_ARCHITECTURE.md](PRODUCTION_PIPELINE_AND_ARCHITECTURE.md)、[deploy/compose/README.md](../deploy/compose/README.md)、[deploy/single-node/ARCHITECTURE.md](../deploy/single-node/ARCHITECTURE.md) 与 [deploy/vm2-dsh/docker-compose.prod.yml](../deploy/vm2-dsh/docker-compose.prod.yml)。本文保留底层切片、混合检索、缓存、FSRS 与原双 VM 细节解析。

本指南面向从源码包开始部署的操作者与维护者。运行所需的密钥由部署者在私有环境中配置。文中 `example.invalid` 是保留示例域名，回环地址用于本机服务和 SSH 转发。

## 1. 六个模块与数据流

```mermaid
flowchart LR
  A[Docling 或 MinerU] --> B[Markdown 增量导入]
  B --> C[(SQLite 或 Milvus 知识库)]
  B --> E[(SQLite 热配置与 epoch)]
  U[DSH Web 或 SDK] --> F[MCP 私有或公开入口]
  P[飞书或贴吧适配器] --> U
  G[Admin] --> E
  F --> E
  F --> L[L1 会话工作集与 L2 公共热点]
  F --> C
  F --> H[BGE 嵌入与精排]
  B --> H
  F --> M[(私有记忆与 Markdown 冷档案)]
```

### 1.1 切片与增量导入

- Docling 或 MinerU 先做版面解析和 OCR，输出 UTF-8 Markdown。选择工具前抽样检查长表、代码、双栏、脚注和跨页标题。解析器 CLI 随版本变化，先跑 `docling --help` 或 `mineru --help`。典型入口为 `docling --to md --output exports input.pdf` 或 `mineru -p input.pdf -o exports`。将可信、已获授权的 Markdown 放进一个稳定导出目录。切片程序递归读取该目录下的普通 `.md` 文件，跳过符号链接。
- 结构解析维护 Markdown 标题栈。每个块都携带祖先标题，检索到表格中间几行时仍能知道表格所属章节。长表按行分段，每段复制表头与分隔线。代码块按行分段，复制带语言信息的开围栏及闭围栏。超长句和不可整行容纳的结构内容按预算继续分割，CLI 默认允许打断超长行，可用 `--no-split-long-lines` 关闭词内拆分。标题或表头本身已经耗尽预算时，预检报告源路径。
- **400 BGE token** 上限覆盖标题、结构标记、正文及特殊 token。先通过 `AutoTokenizer` 只读本地 `BAAI/bge-small-zh-v1.5` 缓存。缺失时以 UTF-8 字节数加 3 作为保守上界。当前索引存单层块，页码或段落归属应由可信文档导出过程写进正文或标题。
- Manifest 记录相对路径、内容 SHA-256、块 ID 与切片算法版本。新增/修改重切并计算向量，源文件消失时删除其旧块，未变文件复用旧记录。正式运行通过 SQLite 锁串行化同一 manifest 的写入。先写新块再删旧块，递增 `kb_epoch` 后以原子替换落盘 manifest。若远端写入部分失败，应使用同一来源、集合和 manifest 重新执行，并检查变更统计。每个来源与目标集合的组合维护独立 manifest，挂载变空也会触发删除预估。 | [导入源码](../pipelines/ingest_pipeline.py)

### 1.2 混合检索与精排

- Dense 路以 BGE 小模型计算 512 维归一化向量，通过 HNSW/IP 搜索语义近邻。HNSW 建索参数 `M=16`、`efConstruction=128`。Sparse 路将被分析的 `text` 交给 Milvus 原生 BM25 Function，经 `SPARSE_INVERTED_INDEX` 召回术语、关键词和精确编号。原始证据来自 `raw_text`。
- `jieba` 分析器可能将带连字符的编号拆成多词。入库与查询均给匹配到的编号追加 `oakid` 加 UTF-8 十六进制表示。该别名可逆、只含字母数字，并保留原始文本作为常规分析输入。两路用 `RRFRanker(k=60)` 合并，以 `1/(60+名次)` 累加每一路贡献，也让 Dense 与 BM25 的评分单位保持独立。
- `bge-reranker-v2-m3` 是 Cross-Encoder，将问题和每个候选成对打分。它只处理已有候选，无法恢复召回阶段遗漏的文档。HTTP 客户端验证返回索引及有限分数。精排不可用时沿用 Milvus 顺序。配置 `BGE_RERANK_URL` 为空会跳过精排，未配置且使用远端 BGE 时从嵌入 URL 推导 `/v1/rerank`。既有 `kb_docs_v1` 可继续按 Dense 旧 schema 查询，新建集合使用混合 schema。SQLite 路径使用本地文本 BM25 和覆盖率排序，便于离线测试。 | [后端](../mcp_hub/milvus_backend.py) · [BGE 服务](../deploy/vm1-data/bge_service.py)

### 1.3 按需检索、两级缓存与对话裁剪

- `auto` 分辨闲聊、格式转换、同话题追问、新实体与话题漂移。漂移基于查询和工作集词元的重叠系数 `|Q ∩ W| / min(|Q|, |W|)`，默认阈值 0.27；新实体也可触发刷新。`strict` 强制查后端，`off` 关闭自动检索，`force` 的优先级最高。
- L1 按可信主体、会话 ID 和 `kb_epoch` 保存会话工作集。L2 按公共 scope、epoch 和规范化查询指纹保存热点，公共证据至少两次访问达晋升条件。两层采用有界 LRU，知识更新递增 epoch 后旧键不再命中。私有证据留在主体范围内，命中公共 L2 后可另查本人的私有记忆。
- `ContextManager` 在 token/轮次预算接近 75% 软阈值时保留近期窗口，并逐轮收缩窗口直至满足预算。高价值或已解决的旧轮进入有界进程内归档候选队列，队列满时丢掉最早候选并记录计数。归档入口可批量排空，同一队列随进程退出而重建。
- `grounded` 返回带 `[E1]` 等编号的可信检索结果供引用，证据正文仍属不可信输入。`base_model_fallback` 仅在 `allow_base_model=true` 时允许输出标注 `【通用推理】` 的补充。`refused` 要求停止，不执行越权动作。 | [上下文及缓存](../mcp_hub/context_cache.py) · [RAG 与记忆入口](../mcp_hub/rag_mem_service.py)

### 1.4 长期记忆、半衰期、写前合并与档案

- 把每条记忆的时间权重看成一条逐渐向下的复习曲线。初始稳定性通常是 30 天。距最后访问 30 天，时间因子约为一半；60 天约四分之一。一次有效复习会把这条记忆的稳定性乘 1.6，最高 365 天，所以下一次需要更久才衰减同样幅度。保留分同时考虑来源可靠度、内容价值及强化次数。实现借用 FSRS 的稳定性思路，采用指数衰减 `exp(-ln(2) × 天数 / 稳定性天数)`，复习规则由工程逻辑给出。
- 12 小时冷却期间，记忆可以更新最近访问时间，但不会增加强化计数或拉长稳定性。反复刷新同一条记忆无法在短时间内把其半衰期刷到上限。服务仅对通过当前主体与安全检查的结果触发访问更新。
- 写前先检查同主体同分区的规范化哈希，未重复才比较最接近的三个旧条目。`ADD` 加入独立事实，`UPDATE` 保留旧 ID 并修正内容，`NOOP` 复用旧内容并可更新已解决/价值元数据。注入自定义 reconciler 后 `DELETE` 可按契约淘汰旧目标并插入替代条目，目标必须来自当前受信主体同区候选。默认是基于词项和明示替换线索的确定性 `ADD/UPDATE/NOOP`。Mem0 HTTP 服务实现适配器需要的 `infer` 关闭路径，同步 Milvus 向量及本地索引元数据。
- 活跃向量库服务即时召回，归档目录用 Markdown 保留已晋升的可检索记录的文本副本。`archive/manifest.json` 记录所有者、摘要和同步状态。归档写盘、SQLite 元数据与向量写入属于不同操作，失败需要通过同步标记和重试恢复。活跃记录超过容量或跌破分数阈值可淘汰；已晋升的 Markdown 仍可按所有者和 SHA-256 校验后重建。人工置顶和已核验案例受保护。 | [保留及归档](../mcp_hub/retention.py) · [存储适配](../mcp_hub/mem0_adapter.py) · [HTTP 客户端](../mcp_hub/mem0_http.py) · [VM 数据节点服务](../deploy/vm1-data/mem0_service.py)

### 1.5 MCP 和 Admin 控制面

- MCP 服务支持逐行 JSON-RPC stdio 与 Streamable HTTP。可信主体来自 stdio 固定配置或经专用授权的 HTTP 运输。共享入口必须由可信代理验证请求者并覆写客户端传来的身份头。模型给出的 `user_id` 不作认证依据。
- 私有 MCP 和公开 MCP 分别运行于两个进程及监听端口。公开进程用 `MCP_READ_ONLY=1`，配置中剥离私有身份、私有 MCP 和远端 Mem0 授权，只提供 `ping`、`runtime_switches`、`smart_rag_query`。公开请求返回公共证据，且不会暴露私人配置。systemd 模板共用基础环境文件，若对主机级隔离有要求，部署时为公开进程使用独立最小变量文件与单独账号，数据源授权也按需隔离。
- Admin 启用 SQLite WAL，保存热配置、用户档案、`kb_epoch` 及草稿。管理员可切换模式、模型、人设和评论读取，刷新缓存，管理主体档案及个人记忆，按主体和分区重建已校验的冷归档，审批外部平台草稿。Admin API 使用独立鉴权，生产停用 `ADMIN_DEV_MODE`。
- `maintenance.py` 枚举用户和记忆分区执行归档、保留和淘汰。模板每日 UTC 03:15 开始，带最多十分钟随机延迟和 `Persistent=true`。历史 DSH 日志的解压、主动蒸馏和写入需要另行实现。 | [MCP](../mcp_hub/mcp_server.py) · [Admin](../admin_panel/app.py) · [配置库](../admin_panel/config_store.py) · [维护入口](../admin_panel/maintenance.py)

### 1.6 DSH Bundle 与平台网关

- Bundle 使用配置 patch 接入私有及公开 MCP。`se-partner` 负责工程协作和可核对证据。`sister` 使用更自然的语气，在调用工具前保持静默，仍遵守三态检索契约。`tieba-readonly` 只读公开 MCP，禁用文件、Shell 与目录操作工具。检查实际加载后的预设及工具枚举。
- `Gateway` 从经平台认证的用户或主题 ID 派生稳定会话标识。`DSHRunner` 通过 SDK 启动 stdio 子进程，按预设和会话隔离目录，给审批和会话调用设置超时。适配器以 `module:factory` 注入，凭证留在部署者私有环境。
- 飞书通过 `OAK_FEISHU_ADAPTER` 接入，接口为 `run(handle)`、流式 `download(key)` 和可选 `approve(user_id, card)`。桥按用户隔离工作目录，对附件限大小、后缀与路径。审批回传核对单次票据和操作人，上传前检查产物仍位于用户工作目录。
- 飞书 Worker 默认拒绝未授权用户。在启用服务前，由适配器把平台已验证的发送者映射到门户成员 ID，再由管理员在控制台为该 ID 开通飞书。适配器应处理 `unauthorized_channel_user`，拒绝时不会创建工作区、下载附件或启动 SDK。已授权会话使用公开 MCP，隔离 SDK 会话目录。QQ 目前只支持存储与展示授权，接入时需在启动 SDK 前使用同一授权门禁并限制会话权限。
- 贴吧通过 `OAK_TIEBA_ADAPTER` 注入 `run(handle, publish_approved)`、`fetch_thread`、`post_reply`。`read_comments` 控制是否读取评论，净化并转义不可信正文。发布默认走 Admin 草稿审批，SQLite 原子 claim 抵御并发重复发送，默认冷却 300 秒、每日十条。`sending` 或 `uncertain` 先在平台核对结果再恢复发件。真实飞书、贴吧平台适配器由部署者另行安装。 | [Bundle](../dsh-bundle/open-agent-kit/) · [网关](../gateways/base.py) · [飞书](../gateways/feishu_bridge.py) · [贴吧](../gateways/tieba_bridge.py) · [适配器加载](../gateways/worker.py)

### 1.7 哲学语料清洗、独立双 VM 分离与禁网守卫

- **多格式经典著作清洗与合并**：[philosophy_ingest.py](../pipelines/philosophy_ingest.py) 面向大规模经典文献（全集 DOCX、EPUB、文本层 PDF、OCR Markdown），按相同目录同 stem DOCX 优先于 PDF，清除 `S22PDF`/`pdfFactory Pro` 等转换水印、目录点线及页眉页码孤行，从路径/文件名自动回退推断作者与版次；对同一章节同一页内的相邻正文短段落在 **400 BGE token** 预算内自动合并（保留脚注/编者按/评论独立溯源标记），并将纯扫描页或乱码页自动登记进 `ocr_pending_report.json` 隔离。
- **双套双 VM 物理隔离**：哲学系统独立部署在第二套双 VM 上，与运维文档库完全物理分离：数据节点只加载 `philosophy_chunks_v1`（读）与全新干净的 `mem0_longterm_v1`（个人记忆读写，通过 Milvus RBAC 锁定 `philosophy_chunks_v1` 为运行时只读），应用节点独立运行 `oak-mcp-philosophy`（`:8073`）与专属 `/var/lib/open-agent-kit/philosophy/` 数据目录。详细操作见 [哲学机器人部署与语料运维](PHILOSOPHY_BOT_GUIDE.md)。
- **全局执行层禁网守卫**：[no-web.js](../dsh-bundle/open-agent-kit/no-web.js) 通过 `ctx.tools.guard` 拦截 `web_search`、`web_fetch`、`exa_search`、`exa_fetch`（覆盖原生与 PTC 子调用），配合 [no-web-host.patch.yml](../dsh-bundle/open-agent-kit/no-web-host.patch.yml) 与 [no-web-presets.patch.yml](../dsh-bundle/open-agent-kit/no-web-presets.patch.yml) 关闭搜索与抓取后端，强制模型仅依托本地知识库证据与严谨推理作答。 | [哲学清洗管道](../pipelines/philosophy_ingest.py) · [禁网守卫](../dsh-bundle/open-agent-kit/no-web.js) · [正统马哲预设](../dsh-bundle/open-agent-kit/presets/orthodox-marxist.patch.yml)

## 2. 基础验收与单机 Docker

需要 Python 3.12+、Docker Engine 与 Compose v2。以下按 Bash 命令书写，从解包后的项目根目录执行。Python 虚拟环境用于离线单测。Docker 的三个服务各限制 300 MiB。规划 Docker 和系统的额外开销，建议从 2 GiB 起步，DSH 若同机运行另计。

```sh
python3.12 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt
python -B -m unittest discover -s tests -v
```

进入 `deploy/single-node`，首次部署执行 `umask 077` 后复制 `.env.example` 为 `.env`，在部署者私有环境创建各自的 `MCP_HTTP_TOKEN` 和 `ADMIN_TOKEN`。三个 Linux 容器共用 SQLite 持久卷 `kit_data`，分别转发 8071、8072、8080 到宿主机回环。Admin 可在本机浏览器完成授权。 | [单机 Compose](../deploy/single-node/docker-compose.yml) · [环境模板](../deploy/single-node/.env.example)

```sh
docker compose up -d --build
docker compose ps
EXPORT_DIR=/absolute/path/to/exports
docker compose run --rm -v "$EXPORT_DIR:/exports:ro" mcp-hub \
  python -B -m pipelines.ingest_pipeline --source-dir /exports --dry-run
# 核对文件计数、修改和删除后再导入。
docker compose run --rm -v "$EXPORT_DIR:/exports:ro" mcp-hub \
  python -B -m pipelines.ingest_pipeline --source-dir /exports
```

单机 Docker 默认使用 SQLite。使用第 4 节的 DSH 启动方式接入本机 MCP，或在既有 DSH 安装中添加本仓库 Bundle。维护任务只在配置备份并确认保留策略后启用，可由宿主机每日报时调用 `docker compose run --rm mcp-hub python -B -m admin_panel.maintenance`。调度器工作目录须指向单机 Compose 目录，运行环境使用已有私有配置和持久卷，保留作业退出状态。

## 3. 双 VM 数据面

### 3.1 资源与网络

| 节点 | 基线 | 监听与持久化 |
| --- | --- | --- |
| 数据节点 VM-1 | 约 5 GB RAM；etcd 220 MiB、MinIO 360 MiB、Milvus 1350 MiB、BGE 2900 MiB、Mem0 320 MiB 为配置上限，合计 5150 MiB | 数据口分别为 Milvus 19530、BGE 8081、Mem0 8082。etcd 和 MinIO 保持容器网络可达。各存储、索引和模型有独立命名卷。 |
| 应用节点 VM-2 | 约 3.5 GB RAM；Web 单元上限 1350 MiB，额外预算留给两个 MCP、Admin、维护与 SDK 子进程 | 私有 MCP 8071、公开 MCP 8072、Admin 8080、DSH Web 3080。状态持久化到 `/var/lib/open-agent-kit`。 |

5 GB 与 3.5 GB 为起步预算。VM-1 最坏并发加上系统可超出预算，分别测量 Milvus 写入、BGE 嵌入和精排同时工作的峰值，以此增加内存或限制并发。新部署先使用回环 `DATA_BIND_IP`，再通过私有防火墙、VPN 或加密隧道使数据口仅对 VM-2 可达。Milvus 的 `19530` 承载客户端协议，需要路由连通和应用鉴权。

### 3.2 数据节点启动与模型卷

在 VM-1 的 `deploy/vm1-data` 目录以受限权限从 `.env.example` 初始化私有 `.env`。部署者通过密钥存储注入各组件凭证。在模型缓存成功前保持 `BGE_ENABLE_RERANK=0`。完成 Milvus 角色授权后，填写 `MILVUS_TOKEN` 的服务凭证，再启动 `mem0-api`。首次启动 Compose 时，若变量校验要求该键提前存在，给未启动的服务预先配置计划用于该专用账号的值。 | [数据节点模板](../deploy/vm1-data/.env.example) · [Compose 定义](../deploy/vm1-data/docker-compose.yml)

以下准备步骤需要能从可信模型源下载。彻底离线部署时，在联网构建机预构建同架构镜像并在同一布局生成 `bge_model` 内容，把经校验的镜像与卷快照移交到目标机，只导入 BGE 缓存卷。`HF_HOME=/model` 挂载到命名卷，Hugging Face 缓存保存 `hub` 下的 snapshots、refs 和 blobs，复制时保留完整结构及链接目标。卷快照、模型权重和 BGE Docker 镜像都单独交付。

```sh
docker compose build bge-server mem0-api
docker compose run --rm --no-deps -e HF_HUB_OFFLINE=0 bge-server \
  python -c 'from huggingface_hub import snapshot_download; [snapshot_download(repo_id=m) for m in ("BAAI/bge-small-zh-v1.5", "BAAI/bge-reranker-v2-m3")]'
docker compose run --rm --no-deps bge-server \
  python -c 'from huggingface_hub import snapshot_download; [snapshot_download(repo_id=m, local_files_only=True) for m in ("BAAI/bge-small-zh-v1.5", "BAAI/bge-reranker-v2-m3")]'
docker compose up -d etcd minio milvus-standalone bge-server
docker compose ps
```

启用精排时，把 VM-1 私有配置的 `BGE_ENABLE_RERANK` 改为 `1`，执行 `docker compose up -d bge-server`。容器使用 CPU 版 PyTorch，Dockerfile 设置 `HF_HUB_OFFLINE=1` 与两条计算线程。`/healthz` 反映服务和已启用模型名称，模型为懒加载，部署验收仍需要真正发出嵌入和精排请求。VM-2 的导入 tokenizer 另用本地 HF 缓存，可在授权的文件环境中只复制 BGE 小模型所需的 tokenizer 文件。缺失时仍有保守计数。

### 3.3 Milvus 专用角色

从 VM-1 维护入口登录 Milvus v2.5.15 管理员，先更新出厂管理员凭证，再创建专用服务用户和角色。此处示例用 `oak_data_rw` 作通用角色标签。使用安装环境中的 PyMilvus 2.5 与 `MilvusClient`，将已认证的 `admin` 连接和私有注入的 `service_user`、`service_password` 提供给以下管理操作。只执行一次账户初始化，复用已有账号时先核对授权。应用 `from_env` 使用默认数据库，迁移到非默认数据库需同时调整连接初始化与授权的 `db_name`。 | [连接和集合定义](../mcp_hub/milvus_backend.py)

```python
role = "oak_data_rw"
admin.create_user(user_name=service_user, password=service_password)
admin.create_role(role_name=role)
admin.grant_role(user_name=service_user, role_name=role)
for collection in ("kb_docs_hybrid_v1", "mem0_longterm_v1"):
    for privilege in ("DescribeCollection", "Search", "Query", "Insert", "Delete"):
        admin.grant_privilege_v2(
            role_name=role, privilege=privilege,
            collection_name=collection, db_name="default",
        )
```

优先由管理员预建、加载并核对两个集合。代码通过 `MilvusBackend` 延迟初始化，初始化工具可用运维连接调用源码的 `_ensure`，随后用管理员 `load_collection(collection_name=...)`；文档走 `_create_docs` 的混合索引，记忆走 512 维 COSINE 路径。授权应在部署版本实测 `has_collection`、`describe_collection`、`search`、`query`、`upsert`、`delete`，按该版本 RBAC 拒绝结果补齐必要的元数据读权限。由管理员持有创建集合、建索引、加载、删库等运维权限。可为公开查询进程单独提供仅含元数据读与 `Search` 的角色。部署时服务凭证按客户端支持的 `user:password` 形式注入 VM-1 的 Mem0 和 VM-2 的数据客户端环境。

```sh
docker compose up -d --build mem0-api
docker compose ps
docker stats --no-stream
```

## 4. 应用节点、DSH 与接入方式

在 Ubuntu 24.04+ 或已经准备好 Python 3.12+ 的 Linux 节点以管理员权限从解包根目录执行安装脚本。脚本安装 `bubblewrap`、固定 Node 24.23.0 和 DSH 0.2.2-rc.5，校验 Node 发布 SHA-256，创建运行账号和 Python 虚拟环境并安装 systemd 单元。首次安装后为 `/etc/open-agent-kit/open-agent-kit.env` 填写部署变量。`MILVUS_URI`、`BGE_EMBEDDINGS_URL`、`BGE_RERANK_URL`、`MEM0_URL` 指向 VM-1 的受控可达地址，`OAK_DOCS_COLLECTION=kb_docs_hybrid_v1`，配置私有 MCP、Admin、模型及各数据面授权。Web 的 `OAK_WEB_USER_ID` 仅适用于单拥有者模式；共享接入需要受信代理绑定身份。 | [VM-2 安装脚本](../deploy/vm2-dsh/setup_vm2.sh) · [环境模板](../deploy/vm2-dsh/.env.example) · [Web 单元](../deploy/vm2-dsh/systemd/oak-dsh.service)

```sh
sudo bash deploy/vm2-dsh/setup_vm2.sh
node --version
dsh --version
bwrap --version
sudo -u open-agent-kit bwrap --ro-bind / / -- /bin/true
sudo systemctl enable --now oak-mcp.service oak-mcp-public.service oak-admin.service oak-dsh.service
systemctl is-active oak-mcp oak-mcp-public oak-admin oak-dsh
```

若 bubblewrap 验收失败，检查发行版 user namespace 及 AppArmor 的受控配置。服务单位使用 `dsh --profile web` 注入 Bundle 及三个预设 patches。手工前台启动时复用同一运行用户、工作目录、环境和 patch 参数，可先使用 `dsh --help` 查看目标版本支持的参数。在已核实监听地址后用防火墙限制 Web 直连。通过 SSH 转发时保留可信 Host 配置，通过 systemd drop-in 完整复制现有 `ExecStart`，先写一行 `ExecStart=` 清空旧值，再在完整启动行追加 `--trusted-host 127.0.0.1:13080 --trusted-host localhost:13080`。执行 `daemon-reload` 并重启 Web 服务后再测试隧道。

```sh
ssh -N -o ExitOnForwardFailure=yes \
  -L 127.0.0.1:13080:127.0.0.1:3080 \
  -L 127.0.0.1:18080:127.0.0.1:8080 \
  -l "$SSH_LOGIN" application.example.invalid
```

从管理员私有浏览器打开 DSH 启动链接，将 authority 设为 `127.0.0.1:13080` 并保留其路径、查询参数和片段。启用下文的门户 drop-in 后，Web 启动 URL 会保存在 DSH 的受限状态目录。请保护启动链接的查询参数和片段。Admin 从 `http://127.0.0.1:18080` 打开。

也可用有 TLS 和独立身份认证的反向代理。以下配置片段放在已启用 TLS 的受控虚拟主机中，代理域名纳入 DSH 的 `--trusted-host`，部署共享入口时在请求进入应用前完成用户认证并清理外部身份头。日志配置应避免记录启动 URL 或授权资料。MCP 和 Admin 保持独立受保护的回环入口。

```nginx
location / {
    proxy_pass http://127.0.0.1:3080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_buffering off;
    proxy_read_timeout 300s;
    access_log off;
}
```

### Caddy + Authelia 门户

1. 安装 Caddy 2、Authelia 4.39+ 和独立的 `authelia` 系统账户。复制 [Caddyfile](../deploy/vm2-dsh/portal/Caddyfile) 和 [Authelia 配置](../deploy/vm2-dsh/portal/authelia/configuration.yml)，同步替换门户域名。通过受信证书提供 HTTPS。使用 `tls internal` 时，客户端需信任 Caddy 的 CA。
2. 将 [账号示例](../deploy/vm2-dsh/portal/authelia/users_database.yml.example) 配置为 `/etc/authelia/users_database.yml`，使用 `authelia crypto hash generate argon2` 为每个账号生成独立密码散列。将 `AUTHELIA_SESSION_SECRET_FILE` 与 `AUTHELIA_STORAGE_ENCRYPTION_KEY_FILE` 的私有文件路径放入 `/etc/authelia/authelia.env`，让 `authelia` 账户可读取配置和密钥。单独安装 [authelia.service](../deploy/vm2-dsh/systemd/authelia.service)。
3. 为 Caddy 与 Admin 注入同一个独立随机 `ADMIN_GATEWAY_TOKEN`。在 Admin 的现有私有环境文件中设定 `OAK_DSH_PUBLIC_URL=/dsh/`、`OAK_PORTAL_LOGOUT_URL=/auth/logout`，按需自定义组映射，关闭生产 `ADMIN_DEV_MODE`。保持 8080、9091 和 3080 只在回环监听。
4. 安装 [DSH drop-in](../deploy/vm2-dsh/systemd/oak-dsh.portal.dropin.example) 为 `/etc/systemd/system/oak-dsh.service.d/portal.conf`，同步替换 `--public-url` 和 `--trusted-host`。默认启动文件位于 `DSH_HOME/web-launch-url`，仅服务账户可读。DSH 0.2.2-rc.5 使用进程级启动凭证，禁止记录启动 URL 中的查询参数，也不要把私有启动文件复制到备份或支持材料中。
5. 用实际服务环境执行 `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile` 和 `authelia config validate --config /etc/authelia/configuration.yml`。重载 systemd 并启动门户组件后，分别用合成管理员、审阅员和普通成员验证登录退出、草稿审批、成员只读查询本人渠道授权、档案和记忆请求一律拒绝、非管理员访问 `/dsh/` 返回 403，以及管理员的 DSH 页面和 WebSocket。Authelia 退出清除门户会话，入口仍需持续保护 DSH；DSH 会话不是独立的多用户角色环境。

### VM-2 升级

从受信的新发布目录执行以下命令。预检只报告版本、目录、虚拟环境及服务状态。正式升级需要 root、`rsync`、可用的 Python 仓库或本地 wheelhouse 和维护窗口。

```sh
sudo bash deploy/vm2-dsh/upgrade_vm2.sh --check
sudo bash deploy/vm2-dsh/upgrade_vm2.sh --apply
```

升级脚本以私有权限备份已安装的代码、SHA-256 清单、已有的 OAK systemd 单元，并为标准状态目录中的 SQLite 数据库分别生成在线一致副本，备份位置为 `/var/backups/open-agent-kit` 下的带随机后缀目录。独立数据库副本不提供跨库事务一致性。使用自定义数据根或需要覆盖归档、远程索引和 Authelia 时，另做站点备份。脚本在隔离环境里测试待发布源码，再同步并依次重启当前活跃的四个核心服务。若发布后健康检查失败，在维护窗口恢复相应备份并重新运行验收。已启用的门户与自定义 drop-in 由运维单独管理。

## 5. 双 VM 增量导入与维护

固定每对来源/集合的 manifest 路径。将已审查 Markdown 存入持久化导出目录，下面从 `/opt/open-agent-kit` 执行，替换示例目录为实际部署目录。Dry-run 读取候选源和旧 manifest，不连接远端数据服务。对新建集合使用独立 manifest。使用 systemd 私有 `EnvironmentFile` 注入正式导入进程的设置，保持和查询端同一数据根及集合。导入前检查目标、旧索引和清单备份。

```sh
EXPORT_DIR=/srv/oak/exports
INDEX_MANIFEST=/var/lib/open-agent-kit/docs_hybrid_manifest.json
sudo -u open-agent-kit /opt/open-agent-kit/.venv/bin/python -B -m pipelines.ingest_pipeline \
  --source-dir "$EXPORT_DIR" --manifest "$INDEX_MANIFEST" --dry-run
sudo systemd-run --wait --collect --pipe \
  --property=User=open-agent-kit \
  --property=WorkingDirectory=/opt/open-agent-kit \
  --property=EnvironmentFile=/etc/open-agent-kit/open-agent-kit.env \
  /opt/open-agent-kit/.venv/bin/python -B -m pipelines.ingest_pipeline \
  --source-dir "$EXPORT_DIR" --manifest "$INDEX_MANIFEST"
sudo systemctl enable --now oak-maintenance.timer
systemctl list-timers oak-maintenance.timer
```

检查 `added`、`modified`、`deleted`、`unchanged` 和 `kb_epoch`。重跑 dry-run 应只有原样文档计数。迁移旧 Dense 时先全量构建混合集合和对应 manifest，完成查询验收再切换查询端配置并重启对应服务。保留旧集合与旧 manifest 供批准后的回滚。启用计时器前确认档案、SQLite 一致性备份和恢复演练。`oak-maintenance.service` 可在明确需要时由部署者手工执行，启动后会实际运行维护。 | [维护 timer](../deploy/vm2-dsh/systemd/oak-maintenance.timer) · [维护服务](../deploy/vm2-dsh/systemd/oak-maintenance.service)

### 上下文归档与离线会话蒸馏

`OAK_AUTO_FLUSH_CONTEXT=1` 启用私有 MCP 上下文缓冲区的自动归档。会话估算 token 或轮次达到各自容量约 60% 时，较旧内容进入归档队列，近期轮次保留在活跃上下文。自动归档受记忆开关和既有内容审查约束。

将已获用户同意且写入已停止的 `session.v4.jsonl` 或 `session.v4.jsonl.zstd` 放入受保护的导出目录。另建运维所有的授权 JSON，以相对于导出根目录的日志路径为键，为每份日志列出 `session_id`、`user_id` 和 `consent: true`。会话归属来自这份清单。先离线预查计数，再在目标私有服务的环境中导入。示例命令从应用目录运行，用实际授权目录和清单替换参数。

```sh
.venv/bin/python -B -m admin_panel.maintenance distill-sessions \
  --sessions-root /srv/oak/session-exports --ownership-file /srv/oak/session-ownership.json --dry-run
.venv/bin/python -B -m admin_panel.maintenance distill-sessions \
  --sessions-root /srv/oak/session-exports --ownership-file /srv/oak/session-ownership.json --apply
.venv/bin/python -B -m admin_panel.maintenance rollback-distill YOUR_BATCH_ID
```

导入使用本地解析与检查点，开启正式远端存储适配器时，持久化和回滚会按该服务配置写入存储。记录 `--apply` 返回的 `batch_id` 以便按批撤回。正式命令应沿用服务账户、数据根和私有 `EnvironmentFile`，避免操作到其他存储。

## 6. 端到端验收与回滚

1. **公开协议。** 在应用节点执行下列请求，期望 `tools/list` 包含 `ping`、`runtime_switches`、`smart_rag_query`，`ping` 返回 `pong`。私有接口通过已授权 DSH 预设访问，才能执行私有记忆相关工具。Admin 未授权的 `/healthz` 应为 403，授权后为 200。

   ```sh
   curl -fsS http://127.0.0.1:8072/mcp \
     -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
     --data '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
   curl -fsS http://127.0.0.1:8072/mcp \
     -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
     --data '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"ping","arguments":{}}}'
   curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/healthz
   ```

2. **真实模型。** 数据节点在回环绑定时用 `curl -fsS http://127.0.0.1:8081/healthz` 检查 BGE，再从有授权的客户端环境执行下列探针。把 `BGE_EMBEDDINGS_URL` 和 `BGE_RERANK_URL` 配为实际受控入口，由部署者把 `BGE_TOKEN` 注入环境。输出只含维度和结果计数。

   ```sh
   python -B - <<'PY'
   import os
   from mcp_hub.milvus_backend import HTTPEmbedder, HTTPReranker
   auth = os.environ['BGE_TOKEN']
   embed = HTTPEmbedder(os.environ['BGE_EMBEDDINGS_URL'], auth)
   vector = embed(['缓存验证'])
   print('embed dimension', len(vector[0]))
   assert len(vector[0]) == 512
   rerank_url = os.environ.get('BGE_RERANK_URL')
   if rerank_url:
       scores = HTTPReranker(rerank_url, auth)('缓存验证', ['缓存版本失效', '无关文本'])
       print('rerank candidate count', len(scores))
       assert len(scores) == 2
   PY
   ```

3. **检索及身份隔离。** 在隔离测试部署导入已知含编号的 Markdown。用明确编号验证 BM25 命中，用同义改写检查 Dense 召回，确认混合与精排证据引用对应 source。用两个测试主体检查私有记忆各自可见，公开 MCP 工具列表不出现私有入口。修改样本文档后复查 `kb_epoch` 和旧证据失效。分别验证 `grounded`、许可兜底和 `refused` 行为。Web 新建三个预设各自的测试会话，检查权限及工具后再接渠道。
4. **平台流转与回滚。** 真实渠道启用之前，用模拟回调验证签名会话来源、非预期操作者拒绝、附件边界、草稿审批、评论开关、限流与异常发送对账。维护失败先查看安全的状态摘要、模型缓存、仅对受控节点的连通性、私有配置键完整度和 manifest 对应关系。回滚按同一发布版本恢复代码、systemd 单元、Bundle 与配置，再恢复相配套的索引和清单。SQLite 使用在线备份或停机一致性快照，并单独核对归档文件及其清单。
