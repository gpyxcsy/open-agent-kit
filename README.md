# Open Agent Kit (OAK)

[![CI](https://github.com/gpyxcsy/open-agent-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/gpyxcsy/open-agent-kit/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Python 3.12+](https://img.shields.io/badge/Python-3.12%2B-3776AB.svg)](requirements.txt)

**企业级多端抗遗忘记忆底座、Parent-Child 混合知识检索与预模型权限控制平面（基于 DeepSeek Harness）。**

Open Agent Kit 将 **三层抗遗忘记忆引擎（SQLite WAL 事件缓冲 → 独立推理模型指纹去重提炼 → FSRS 半衰期衰减 / 混合召回 / Markdown 冷归档）**、**Parent-Child + Overlap 混合知识检索（Milvus HNSW + 原生 BM25 + RRF + BGE 精排）**、**Linux/POSIX 式预模型访问控制（`owner / group / other` + `rwx` + TTL `sudo` 临时提权）**、**多飞书机器人并发与 Schema 2.0 清爽卡片体验**，以及 **统一会话压缩与归档闭环** 封装为独立基础设施。任何外部渠道（**飞书 `@xmanrui/dsh-im`、QQ 适配器、贴吧、DSH Web 或自研 Bot/Agent**）无需侵入改造，即可即插即用接入整套能力。

> 📘 **面向使用者与管理员的完整操作文档**：请参阅 **[《Open Agent Kit 使用手册》（docs/USER_GUIDE.md）](docs/USER_GUIDE.md)**，涵盖三大 Web 控制台逐屏讲解、FSRS 参数调优、权限表与指令用法、飞书/多端接入步骤与常见排障。

```mermaid
flowchart LR
  Channels["外部渠道<br/>飞书双机器人 (dsh-im 5.12) / QQ / 贴吧 / 自研 Bot"] --> Hub["OAK 多端记忆引擎 & 渠道枢纽<br/>(im_memory_service.py / oak-qq.service / /channels)"]
  Web["DSH Web 工作台<br/>(oak-dsh + oak-im-memory + X-Oak-Preset)"] --> MCP
  Hub <-->|WAL 采集 · 游标提炼 · 压缩归档| MCP["独立 MCP 平面<br/>:8071 私有 | :8072 公开只读 | :8073 专库"]
  Admin["OAK 控制平面 :8080<br/>/ 主台 · Parent-Child 文档管理 · /memory-studio · /channels"] --> Store[("SQLite 真值库<br/>配置 / 昵称别名 / ACL / FSRS / WAL")]
  MCP -->|Pre-Model POSIX ACL 门禁| Store
  MCP --> Archive[("Markdown 冷归档")]
  MCP --> Milvus[("VM-1 数据节点<br/>Milvus 向量 + BGE 精排 + Mem0")]
```

---

## 一、双模态独立部署架构（企业飞书运维版 vs 哲学 QQ 版）

Open Agent Kit 采用**「同一套底层内核，按环境变量与预设自动分流」**的双模式设计，互相完全物理隔离、互不覆盖：

| 维度 | 模式 A：企业运维 / 研发 + 飞书版（`deploy/enterprise-feishu/`） | 模式 B：哲学 / 社群 QQ 版（`deploy/vm2-dsh/`） |
| :--- | :--- | :--- |
| **文档集合与入库管道** | **`OAK_DOCS_COLLECTION=kb_docs_v1`**（`ingest_pipeline.py` `CHUNKING_REVISION=4`，支持同标题短段打包、代码围栏切片、`.docx/.pdf/.xlsx/.html/.md`、H1+H2 `parent_store.sqlite` 父块映射与在线增删改） | `OAK_DOCS_COLLECTION=philosophy_chunks_v1`（`philosophy_ingest.py` 专库去噪 + 2000 字父块） |
| **IM 接入与对话体验** | **`@xmanrui/dsh-im@5.12.0` + `im_memory_service.py` (:8074) + `patch_dsh_im_ui.py` v8**：支持飞书多机器人并发、Schema 2.0 无头 Markdown 卡片、原地替换思考卡零撤回提示、发送人实名解析、专属回复昵称、强制 `[E1]` 参考资料溯源 | `dsh-aurabot-qq` + 独立进程 `oak-qq.service`（Unix socket 强隔离 + L0/L1/L2 日月摘要 + 群友人物画像） |
| **Web 联网策略** | **允许联网查官方文档**（不挂 `no-web` 补丁，保留 `UnsetEnvironment` 防密钥泄露） | 强制离线（挂载 `oak-no-web` 禁网守卫，禁止 `web_search` / `web_fetch`） |
| **内置 Agent 预设** | **`ops-engineer`（运维排障与脚本）、`kb-assistant`（公开只读问答）、`code-architect`（读代码/Agent）、`se-partner`** | `orthodox-marxist`、`se-partner`、`sister`、`tieba-readonly` |
| **知识库更新与探针** | **`/api/corpus/docs` + `/api/corpus/upload` + `/api/corpus/sync` + `/api/corpus/probe`**（拖拽上传覆盖、目录增量同步剔除、弹窗实时检索探针） | `/api/philosophy/upload`（文献追加清洗入库） |

---

## 二、核心技术特性详解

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

## 三、检索精度与压缩效果实测

| 场景 | 优化前 | 优化后（Parent-Child + `CHUNKING_REVISION=4`） |
| --- | --- | --- |
| **哲学典籍 262 本全库（12 道核心题）** | 约 40.4 万碎片，命中 10/12（83.3%），均长 345.7 字 | **350,287 子卡 / 61,219 父块，命中 12/12（100.0%），均长 1,775 字（5.1x）** |
| **企业运维知识库（220+ 份文档 / 含源码与工单手册）** | 21,794 个过度碎裂子块，缺少 H1/H2 父块展开 | **9,142 子切片 / 2,306 完整父文，精确命中率大幅提升且完整保留表格与配置段** |

---

## 四、目录结构与文档导航

```text
open-agent-kit/
├── admin_panel/           # :8080 控制平面 (FastAPI + /, /memory-studio, /channels + /api/aliases & /api/corpus/*)
├── mcp_hub/               # MCP 服务端 (:8071/:8072/:8073)、FSRS 引擎、Milvus+ParentStore 混合检索、多端 WAL 提炼
├── gateways/              # 通用多端网关 (DSHRunner, FeishuBridge, TiebaBridge, worker.py)
├── pipelines/             # Parent-Child 专库清洗 + 企业文档/源码/表格生命周期入库管道
├── dsh-bundle/            # DSH 插件包 (oak-im-memory, oak-no-web, 企业运维/架构/公开问答预设补丁)
├── deploy/
│   ├── single-node/       # 单机 Docker Compose 最小体验编排
│   ├── vm1-data/          # VM-1 数据节点 (Milvus / etcd / MinIO / BGE Embeddings & Reranker / Mem0)
│   ├── vm2-dsh/           # VM-2 应用节点 (哲学 QQ 版: systemd, Caddy/Authelia, oak-qq)
│   └── enterprise-feishu/ # VM-2 企业飞书运维版 (dsh-im 5.12 + im_memory_service + patch_dsh_im_ui v8)
├── docs/                  # 完整手册、架构与交接文档
└── tests/                 # 162 项 Python 单元测试 + 33 项 Node 插件/桥接测试
```

| 文档 | 适用对象 | 说明 |
| --- | --- | --- |
| **[《使用手册》USER_GUIDE.md](docs/USER_GUIDE.md)** | 管理员 / 日常使用者 / 开发者 | **推荐先看**：三大控制台操作、FSRS 调参、ACL 授权、多端接入全流程 |
| [工程交接手册 HANDOVER_MANUAL.md](docs/HANDOVER_MANUAL.md) | 运维 / 接手工程师 | 生产双 VM 拓扑、端口、服务启停、故障排查 |
| [实现与数据边界 ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架构 / 安全审计 | 安全信任边界、隔离原理与数据流向 |
| [详细部署与技术架构指南 DEPLOYMENT_AND_TECH_GUIDE.md](docs/DEPLOYMENT_AND_TECH_GUIDE.md) | 部署工程师 | VM-1 / VM-2 / Caddy / Authelia 从零安装说明 |
| [独立通道隔离部署 OAK_QQ_ISOLATION.md](docs/OAK_QQ_ISOLATION.md) | 渠道插件开发者 | Unix socket RPC 边界与 `oak-qq.service` 最小权限配置 |
| [机器人与语料运维指南 PHILOSOPHY_BOT_GUIDE.md](docs/PHILOSOPHY_BOT_GUIDE.md) | 语料/Bot 运维 | 专库入库规范、DSH 预设与历史归档 |

---

## 五、快速开始 / Quick Start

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

### 方式 B：单机 Docker Compose 快速体验

```sh
cd deploy/single-node
cp .env.example .env        # 填入强随机 ADMIN_TOKEN 与 MCP_HTTP_TOKEN
docker compose up -d --build
```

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

## 六、全量自动化测试 / Test Suite

```sh
# 1. Python 全量回归（162 项：企业文档生命周期、Parent-Child 切分、FSRS 策略、混合检索、ACL/RBAC、飞书记忆、压缩同步）
python -m unittest discover -s tests -p 'test_*.py' -v

# 2. Node DSH/IM 插件、独立通道与三层历史归档测试（33 项）
node --test tests/test_aurabot_philosophy_module.mjs tests/test_oak_qq_bridge.mjs tests/test_oak_qq_history.mjs tests/test_feishu_memory_plugin.mjs
```

---

## 七、开源协议与安全声明

- 本项目采用 **[Apache License 2.0](LICENSE)** 开源协议，允许个人及企业自由使用、修改与商业分发，同时提供明确的专利授权条款。
- 所有示例配置均使用合成占位符与本地回环地址，严禁将真实 `.env`、`*.key`、`*.sqlite*` 提交到版本库（`tests/test_portal_and_rbac.py` 已内置防泄露静态扫描）。
- 如果本项目对你的企业知识库或智能体基础设施有所帮助，欢迎提交 Issue 与 Pull Request！
