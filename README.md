# Open Agent Kit (OAK)

**企业级多端记忆底座、高精度混合知识库与安全控制平面（基于 DeepSeek Harness）。**

Open Agent Kit 将 **三层抗遗忘记忆引擎（WAL 缓冲 → 指纹去重提炼 → FSRS 衰减与混合召回/冷归档）**、**Parent-Child 混合知识检索（Milvus HNSW + BM25 + RRF + Cross-Encoder 精排）**、**统一会话压缩与归档闭环**、以及 **零越权 RBAC 安全边界** 封装为独立后端核心。任何外部渠道（**飞书、贴吧、QQ 适配器、Web/SDK 或自研 Agent**）无需侵入改造，即可即插即用接入整套能力。

```mermaid
flowchart LR
  Channels["外部渠道<br/>飞书 / 贴吧 / QQ 适配 / 自研 Bot"] --> Hub["OAK 多端记忆引擎 & 渠道枢纽<br/>(channel_memory.py / oak-qq.service / /channels)"]
  Web["DSH Web &amp; 工作台<br/>(oak-dsh + dsh-rewind-plugin)"] --> MCP
  Hub <-->|WAL 采集 · AI 提炼 · 压缩归档| MCP["独立 MCP 平面<br/>:8071 私有 | :8072 公开只读 | :8073 专库"]
  Admin["OAK 控制平面 :8080<br/>/ 主台 · /memory-studio · /channels"] --> Store[("SQLite 真值库<br/>配置 / 预设 / FSRS / WAL")]
  MCP --> Store
  MCP --> Archive[("Markdown 冷归档")]
  MCP --> Milvus[("VM-1 数据节点<br/>Milvus 向量 + BGE 精排 + Mem0")]
```

---

## 一、OAK 独有的核心能力（为什么任意第三方插件都能即插即用）

1. **三层持久化记忆引擎（完全脱离具体聊天软件）**
   - **L1 · WAL 事件缓冲与零消耗跳游标**（[channel_memory.py](mcp_hub/channel_memory.py)）：对话事件先落盘 SQLite WAL，内置密钥/提示词注入自动脱敏；纯寒暄、表情包不触发模型调用直接推进游标，大幅节省次卡/按量费用。
   - **L2 · 独立推理模型提炼与指纹去重**：由 OAK 独立进程通过 `OpenAICompatModel` / systemd `LoadCredential` 直调推理接口完成上下文提炼与历史压缩，密钥不进入第三方插件；写前通过 SHA-256 指纹与 `ADD/UPDATE/NOOP/DELETE` 合并，杜绝重复记忆。
   - **L3 · FSRS 半衰期衰减 + 混合召回 + 冷归档**：借鉴 FSRS 记忆曲线（初始 30 天半衰期，12 小时冷却期强化 `×1.6` 至 365 天，来源权重分级）；SQLite 存权威正文，Milvus `mem0_longterm_v1` 提供语义向量召回并与本地关键词做 RRF 融合 + BGE 精排，高价值条目晋升可校验 Markdown 冷归档与重建。
2. **统一会话压缩与归档闭环（Compaction ↔ Archive ↔ Pre-Recall）**
   - 在 `/channels` 统一配置所有预设与渠道的 **上下文压缩线（`thresholdRatio` 默认 `45%`）**、**保留原文比例（`retainRatio` 默认 `8%`）** 与 **归档联动开关**；
   - 触发会话压缩或手动压缩后，自动沉淀摘要到 `zone=context` 与冷归档，并触发一次轻量预召回供下一轮续聊无缝接管；跨会话三层历史（`L0` 原文 → `L1` 日摘要 → `L2` 月印象）带内容指纹幂等压缩，永不重复计费。
3. **Parent-Child + Overlap 高精度知识检索（262+ 典籍实战验证）**
   - `pipelines/philosophy_ingest.py` 与 `ingest_pipeline.py` 支持 DOCX / EPUB / PDF / MD / TXT 结构化清洗、去水印、400 BGE token 精细子卡切片（75 token 句界重叠）进 Milvus，约 2000 字完整父段落在 SSD `parent_store.sqlite` 按需展开；
   - `BAAI/bge-small-zh-v1.5`（512 维 HNSW/IP）+ Milvus 原生 BM25（`jieba` 分词）+ `RRFRanker(k=60)` + `BAAI/bge-reranker-v2-m3` 精排，按 6200 token 证据预算回溯完整上下文并强制标注出处。
4. **即插即用与严密的作用域隔离（所属人 / 所属组 / 其他）**
   - **重插件模式（如 QQ Aurabot）**：插件仅作收发适配壳，通过本机 Unix socket 接入独立进程 `oak-qq.service`；
   - **轻量 SDK/网关模式（飞书 / 贴吧 / 企微 / 自研 Bot）**：直接接入 `ChannelMemoryEngine` 或 `http://127.0.0.1:8071~8073/mcp`；
   - **企业级权限隔离**：Caddy + Authelia Argon2id 三级 RBAC；按 **所属人（`personal`） / 所属组（`group`） / 其他（`public`）** 物理分域；公开渠道（`:8072` / `tieba-readonly`）从协议层剥离所有个人记忆读写能力；DSH 全局挂载 `oak-no-web` 禁网守卫。
5. **三大控制平面（Web Console）**
   - **`/` 主控制台**：语料一键上传入库、实时运行配置（`auto`/`strict`/`off` 三种 RAG 策略 + 自定义预设切换）、主动归档与渠道授权管理；
   - **`/memory-studio` 记忆科学观测台**：120 天 FSRS 遗忘动力学曲线推演、What-If 参数沙盒、只读混合召回探针与全库记忆 CRUD；
   - **`/channels` 多端接入与记忆枢纽**：即插即用接入规范与代码示例、独立提炼模型中转站/参数/只写密钥热更新、**统一会话压缩策略**、**自定义预设完整增删改查**、提示词控制源透视与队列游标管控。

---

## 二、历史试点与全库量化效果 / Benchmark

| 指标 | 约 40.4 万碎片的旧库 | Parent-Child + Overlap 25 本试点 | 262 本去重全库（350,287 子卡 / 61,219 父块） |
| --- | ---: | ---: | ---: |
| 可答核心题全部命中率（grounded / 12 题） | 10/12（83.3%） | 10/12（83.3%） | **12/12（100.0%）** |
| 平均返回证据长度 | 345.7 字 | **1,873.6 字（5.4x）** | **1,775.0 字（5.1x）** |
| 重复率（跨书/同源挤占） | 24.0% | 20.7% | **18.9%** |
| 平均单次检索时延 | 15.18 s | **10.41 s** | 17.01 s（CPU 精排 + 350k 索引） |
| VM-1 Milvus 内存 | 1,429 MiB | **666.7 MiB** | **1,482 MiB（49.4%）** |

---

## 三、架构与服务拓扑 / Architecture

- **VM-1 数据节点（`deploy/vm1-data/`）**：Milvus Standalone（`:19530`）、etcd（`:2379`）、MinIO（`:9000`）、BGE 嵌入/精排服务（`:8081`）、Mem0 HTTP 服务（`:8082`）。
- **VM-2 应用节点（`deploy/vm2-dsh/`）**：
  - `oak-mcp`（`:8071` 私有通用 MCP）、`oak-mcp-public`（`:8072` 公开只读 MCP）、`oak-mcp-philosophy`（`:8073` 哲学专库 MCP）；
  - `oak-admin`（`:8080` Web 控制平面：`/`、`/memory-studio`、`/channels`）；
  - `oak-dsh`（`:3080` DeepSeek Harness Web + `dsh-rewind-plugin` 同窗回退插件 + `oak-no-web` 守卫）；
  - `oak-qq`（独立系统账户托管的多端记忆、历史归档与独立模型直连进程）；
  - Caddy TLS + Authelia Argon2id 统一门户鉴权。

更多工程与部署细节请参阅：
- [工程交接手册 HANDOVER_MANUAL.md](docs/HANDOVER_MANUAL.md)
- [实现与数据边界 ARCHITECTURE.md](docs/ARCHITECTURE.md)
- [详细部署与技术架构指南 DEPLOYMENT_AND_TECH_GUIDE.md](docs/DEPLOYMENT_AND_TECH_GUIDE.md)
- [哲学机器人与语料运维 PHILOSOPHY_BOT_GUIDE.md](docs/PHILOSOPHY_BOT_GUIDE.md)
- [独立通道服务隔离部署 OAK_QQ_ISOLATION.md](docs/OAK_QQ_ISOLATION.md)

---

## 四、快速本地启动与新机部署 / Quick Start & Deployment

### 1. 本地开发与验证（Python 3.12+）

```sh
python -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt

export OAK_DATA_DIR="$PWD/data"
export MCP_TRUSTED_USER_ID=local-user
export ADMIN_DEV_MODE=1   # 仅限本地回环调试，生产禁止启用

uvicorn mcp_hub.mcp_server:create_app --factory --host 127.0.0.1 --port 8071
MCP_READ_ONLY=1 uvicorn mcp_hub.mcp_server:create_app --factory --host 127.0.0.1 --port 8072
uvicorn admin_panel.app:create_app --factory --host 127.0.0.1 --port 8080
```

打开 `http://127.0.0.1:8080` 即可访问主控制台，右上角或导航栏可直达 `/memory-studio` 与 `/channels`。

### 2. 新渠道接入示例（飞书 / 贴吧 / 任意外部系统）

```python
from mcp_hub.channel_memory import ChannelMemoryEngine, OpenAICompatModel

ask = OpenAICompatModel.from_env()  # 读取 OAK_CHANNEL_MODEL_URL / ID / KEY_FILE
engine = ChannelMemoryEngine("channel_memory.sqlite", oak_service, ask=ask)

# 1) 对话前按作用域（所属人 / 所属组 / 公开）安全召回长期记忆
ctx = engine.recall_context("feishu", user_id, query_text)

# 2) 对话后写入 WAL 缓冲（自动脱敏与闲聊跳游标，按阈值后台提炼）
engine.capture(
    "feishu", user_id, kind="private", user_id=user_id,
    speaker=user_id, owner=True, is_bot=False, text=user_text,
)
```

### 3. 生产双 VM 一键部署清单

本仓库不含私有密钥（`.env` / `.key`）、数据库（`.sqlite*`）及原著文献。部署新环境只需：
1. 在 VM-1 运行 `deploy/vm1-data/` 容器编排并缓存 BGE 模型权重；
2. 在 VM-2 运行 [setup_vm2.sh](deploy/vm2-dsh/setup_vm2.sh)（升级用 [upgrade_vm2.sh](deploy/vm2-dsh/upgrade_vm2.sh)）安装运行环境与 systemd 服务；
3. 填入私有环境文件（`/etc/open-agent-kit/open-agent-kit.env`、`philosophy.env`、`vibeai.key`），或直接在 `/channels` Web 控制台在线填写/热更新提炼模型中转站与 API 密钥；
4. 导入自有文档或通过 `/` 控制台一键上传语料，并按需安装任意第三方渠道适配器（如 Feishu/Tieba 网关或 `dsh-aurabot-qq`）。

---

## 五、测试验证 / Test Suite

```sh
# Python 全量回归（记忆核心、混合检索、RBAC、预设 CRUD、统一压缩策略、多端通道）
python -m unittest discover -s tests -p 'test_*.py' -v

# Node 独立通道与历史归档测试
node --test tests/test_aurabot_philosophy_module.mjs tests/test_oak_qq_bridge.mjs tests/test_oak_qq_history.mjs
```
