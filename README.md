# Open Agent Kit (OAK)

[![CI](https://github.com/gpyxcsy/open-agent-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/gpyxcsy/open-agent-kit/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Python 3.12+](https://img.shields.io/badge/Python-3.12%2B-3776AB.svg)](requirements.txt)

**企业级多端记忆底座、高精度混合知识检索与预模型权限控制平面（基于 DeepSeek Harness）。**

Open Agent Kit 将 **三层抗遗忘记忆引擎（WAL 事件缓冲 → 独立模型指纹去重提炼 → FSRS 半衰期衰减与混合召回/冷归档）**、**Parent-Child + Overlap 混合知识检索（Milvus HNSW + BM25 + RRF + BGE 精排）**、**Linux/POSIX 式预模型访问控制（`owner / group / other` + `rwx` + TTL `sudo` 临时提权）**、以及 **统一会话压缩与归档闭环** 封装为独立后端核心。任何外部渠道（**QQ 适配器、飞书、贴吧、DSH Web 或自研 Bot/Agent**）无需侵入改造，即可即插即用接入整套能力。

> 📘 **面向使用者与管理员的完整操作文档**：请参阅 **[《Open Agent Kit 使用手册》（docs/USER_GUIDE.md）](docs/USER_GUIDE.md)**，涵盖三大 Web 控制台逐屏讲解、FSRS 参数调优、权限表与 `/授权` 指令用法、飞书/多端接入步骤与常见排障。

```mermaid
flowchart LR
  Channels["外部渠道<br/>QQ 适配 / 飞书 (dsh-im) / 贴吧 / 自研 Bot"] --> Hub["OAK 多端记忆引擎 & 渠道枢纽<br/>(channel_memory.py / oak-qq.service / /channels)"]
  Web["DSH Web 工作台<br/>(oak-dsh + dsh-im 飞书 + dsh-rewind + X-Oak-Preset)"] --> MCP
  Hub <-->|WAL 采集 · AI 提炼 · 压缩归档| MCP["独立 MCP 平面<br/>:8071 私有 | :8072 公开只读 | :8073 专库"]
  Admin["OAK 控制平面 :8080<br/>/ 主台 · 文档生命周期 · /memory-studio · /channels"] --> Store[("SQLite 真值库<br/>配置 / ACL / 预设 / FSRS / WAL")]
  MCP -->|Pre-Model POSIX ACL 门禁| Store
  MCP --> Archive[("Markdown 冷归档")]
  MCP --> Milvus[("VM-1 数据节点<br/>Milvus 向量 + BGE 精排 + Mem0")]
```

---

## 一、双模态独立部署架构（哲学 QQ 版 vs 企业飞书运维版）

Open Agent Kit 采用**「同一套底层内核，按环境变量与预设自动分流」**的双模式设计，互相完全物理隔离、互不覆盖：

| 维度 | 模式 A：哲学 / 社群 QQ 版（`deploy/vm2-dsh/`） | 模式 B：企业运维 / 研发 + 飞书版（`deploy/enterprise-feishu/`） |
| :--- | :--- | :--- |
| **文档集合与入库管道** | `OAK_DOCS_COLLECTION=philosophy_chunks_v1`（`philosophy_ingest.py` 专库去噪 + 2000 字父块） | `OAK_DOCS_COLLECTION=kb_docs_v1`（`ingest_pipeline.py` 支持代码围栏切片 + 增删改与目录同步） |
| **IM 接入插件** | `dsh-aurabot-qq` + 独立进程 `oak-qq.service`（Unix socket 强隔离） | **`@xmanrui/dsh-im`（飞书长连接 + 流式过程卡 + 话题 + 30MB 文件互传）** |
| **Web 联网策略** | 强制离线（挂载 `oak-no-web` 禁网守卫，禁止 `web_search` / `web_fetch`） | **允许联网查官方文档**（不挂 `no-web` 补丁，保留 `UnsetEnvironment` 防密钥泄露） |
| **内置 Agent 预设** | `orthodox-marxist`、`se-partner`、`sister`、`tieba-readonly` | **`ops-engineer`（运维脚本）、`code-architect`（读代码/Agent）、`kb-assistant`（全员公开问答）、`se-partner`** |
| **知识库更新机制** | `/api/philosophy/upload`（文献追加清洗入库） | **`/api/corpus/docs` + `/api/corpus/upload` + `/api/corpus/sync`（查看清单、覆盖更新、一键删旧文档、目录同步剔除已删文件）** |

---

## 二、OAK 独有的核心能力

1. **可全量定制的三层抗遗忘记忆引擎（完全脱离具体聊天软件）**
   - **L1 · WAL 事件缓冲与零消耗跳游标**（[channel_memory.py](mcp_hub/channel_memory.py)）：对话先落盘 SQLite WAL，内置密钥/注入指令自动脱敏；纯寒暄、表情包不调用模型直接推进游标，显著节省次卡与 Token。
   - **L2 · 独立推理模型提炼与指纹去重**：由 OAK 独立进程通过 `OpenAICompatModel` / systemd `LoadCredential` 直调推理接口完成提炼与历史压缩，密钥绝不暴露给第三方插件；写前通过 SHA-256 指纹与 `ADD / UPDATE / NOOP / DELETE` 合并，消除重复记忆。
   - **L3 · 全局可调 FSRS 动力学 + 混合召回 + 冷归档**：
     - 11 项核心策略参数支持在 `/memory-studio` **热更新**（普通/深度记忆半衰期 `1–365` 天、淘汰阈值分、常驻唤醒线、召回最低相关性、强化倍增系数、防刷屏冷却期、作用域容量上限、召回 Token 预算、写入超限自动淘汰）；内置 **均衡科研 / 敏捷排障 / 高频降噪 / 长期沉淀** 4 套一键模板。
     - 支持**跨页全选批量重设半衰期、批量置顶/归档/删除**，以及可校验 Markdown 冷归档与灾难重建。

2. **Linux/POSIX 式预模型权限控制（Pre-Model ACL + TTL `sudo` + 会话内指令）**
   - **模型运行前硬鉴权**（[config_store.py](admin_panel/config_store.py) / [mcp_server.py](mcp_hub/mcp_server.py) / [rag_mem_service.py](mcp_hub/rag_mem_service.py)）：在请求进入大模型前按可信传输边界解析 **`owner / group / other`** 与 **`rwx`** 位掩码：
     - `owner (rwx)`：所属人/管理者（读写 `personal` 分区 + 执行 + ACL 管理）；
     - `group (r--)`：业务/群组隔离成员（默认只读本 `group-<id>` 分区，绝不串读他人或私聊记忆）；
     - `other (r--)`：外部/默认主体（仅允许公开知识检索，`can_read_memory = False`）。
   - **兼容模式 & 全局严格模式热切换**：ACL 表留空时对已有机器人零冲突；可在 `/channels#acl-board` 一键切换 **`OAK_STRICT_ACL` 全局严格拦截**（内置防锁死校验，至少登记 1 个 `owner` 才允许开启）。
   - **网页 & 对话双端临时提权（`sudo` 租约）**：支持 `1–10080` 分钟临时提权并自动过期回落；在 QQ 群聊/私聊中，管理者可直接发送 **`/授权 @成员 [rw-|rwx|r-x] [分钟]`**、**`/撤权 @成员`**、**`/查权 [@成员]`**，经受限回环令牌实时同步到数据库，且 LLM 无法调用或伪造任何 ACL 写操作。

3. **多预设房间隔离与统一会话压缩闭环**
   - **多端预设房间严格隔离**：各 DSH 预设通过 `X-Oak-Preset` 请求头精准匹配 `runtime_switches`，避免一个房间误领另一个预设的覆盖提示词；预设正文显式约定通用附加提示仅叠加格式/语言等约束，不篡改核心身份。
   - **统一会话压缩与归档闭环**：在 `/channels` 统一调节所有预设的 **压缩触发线（默认 `45%`）**、**保留原文比例（默认 `8%`）** 与 **归档同步开关**，并一键同步写入补丁文件；压缩后自动蒸馏摘要进 `zone=context` 与冷归档，同时为下一轮续聊做一次轻量预召回。
   - **跨会话三层历史 Vault**（[history.mjs](deploy/vm2-dsh/oak-qq/history.mjs)）：`L0` 原始日志 → `L1` 东八区日摘要 → `L2` 月度印象，内容指纹幂等压缩，永不重复计费。

4. **Parent-Child + 企业文档全生命周期检索（262+ 典籍 & 企业代码运维库双模式）**
   - **哲学专库模式**（[philosophy_ingest.py](pipelines/philosophy_ingest.py)）：支持 DOCX / EPUB / PDF / MD / TXT 结构化清洗、去水印、400 BGE token 精细子卡切片（75 token 句界重叠）进 Milvus，约 2000 字完整父段落在 SSD `parent_store.sqlite` 按需还原；
   - **企业知识生命周期模式**（[ingest_pipeline.py](pipelines/ingest_pipeline.py)）：原生支持文档与源码/配置（`.md / .docx / .pdf / .py / .js / .ts / .sh / .yml / .json / .sql / .conf`），代码块自动围栏防碎裂；通过 `/api/corpus/docs`、`/api/corpus/upload`、`DELETE /api/corpus/docs` 与 `/api/corpus/sync` 实现**查看清单、同名覆盖、一键删旧文档与目录增量剔除**；
   - `BAAI/bge-small-zh-v1.5`（512 维 HNSW/IP）+ Milvus 原生 BM25（`jieba` 分词 + 带连字符编号十六进制别名）+ `RRFRanker(k=60)` + `BAAI/bge-reranker-v2-m3` 精排。

5. **三大控制平面与服务运维（Web Console）**
   - **`/` 主控制台**：企业知识库文档增删改与目录同步（企业库模式） / 专库语料一键上传（哲学库模式）、运行配置、用户风格档案与一键进入 DSH 工作台；
   - **`/memory-studio` 记忆科学观测台**：全局 FSRS 策略引擎与 4 套场景模板、120 天遗忘曲线推演与 What-If 沙盒、只读混合召回探针、批量管理工作台（跨页全选/分页调整/高频所有者折叠+弹窗检索/JSON 导出）；
   - **`/channels` 多端接入与记忆枢纽**：全部预设全字段编辑与恢复默认、独立提炼模型端点/参数/只写密钥热更新、统一压缩滑块、POSIX ACL 权限表与全局严格模式开关、以及 **6 大 systemd 核心服务一键在线重启**（Polkit `.pkla` 最小授权）。

---

## 三、检索精度与资源开销 Benchmark

| 指标 | 约 40.4 万碎片的旧库 | Parent-Child + Overlap 25 本试点 | 262 本去重全库（350,287 子卡 / 61,219 父块） |
| --- | ---: | ---: | ---: |
| 可答核心题全部命中率（grounded / 12 题） | 10/12（83.3%） | 10/12（83.3%） | **12/12（100.0%）** |
| 平均返回证据长度 | 345.7 字 | **1,873.6 字（5.4x）** | **1,775.0 字（5.1x）** |
| 重复率（跨书/同源挤占） | 24.0% | 20.7% | **18.9%** |
| 平均单次检索时延 | 15.18 s | **10.41 s** | 17.01 s（CPU 精排 + 350k 索引） |
| VM-1 Milvus 内存 | 1,429 MiB | **666.7 MiB** | **1,482 MiB（49.4%）** |

---

## 四、目录结构与文档导航

```text
open-agent-kit/
├── admin_panel/        # :8080 控制平面 (FastAPI + /, /memory-studio, /channels)
├── mcp_hub/            # MCP 服务端 (:8071/:8072/:8073)、FSRS 引擎、多端 WAL 提炼引擎
├── gateways/           # 通用多端网关 (DSHRunner, FeishuBridge, TiebaBridge, worker.py)
├── pipelines/          # Parent-Child 专库清洗 + 企业代码/运维文档生命周期入库管道
├── dsh-bundle/         # DSH 预设补丁 (企业运维/架构/问答 + 哲学/搭档) 与 oak-no-web
├── deploy/
│   ├── single-node/    # 单机 Docker Compose 最小体验编排
│   ├── vm1-data/       # VM-1 数据节点 (Milvus / etcd / MinIO / BGE / Mem0)
│   ├── vm2-dsh/        # VM-2 应用节点 (哲学 QQ 版: systemd, Caddy/Authelia, oak-qq)
│   └── enterprise-feishu/ # VM-2 企业飞书运维版 (无 QQ, 集成 @xmanrui/dsh-im, 允许联网)
├── docs/               # 完整手册与架构文档
└── tests/              # 147 项 Python 单元测试 + 32 项 Node 集成/桥接测试
```

| 文档 | 适用对象 | 说明 |
| --- | --- | --- |
| **[《使用手册》USER_GUIDE.md](docs/USER_GUIDE.md)** | 管理员 / 日常使用者 / 开发者 | **推荐先看**：控制台操作、FSRS 调参、ACL 授权、QQ 指令、多端接入全流程 |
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

### 方式 C：接管已有项目或飞书 / 自研 Bot 一键接入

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

### 方式 D：生产双 VM 部署清单

本仓库已剔除所有私有密钥（`.env` / `.key`）、数据库（`.sqlite*`）及受版权约束的原始语料。部署全新生产环境只需：
1. 在数据节点（VM-1）运行 `deploy/vm1-data/` Compose 编排并预热 BGE 模型权重；
2. 根据用途选择应用节点（VM-2）部署剧本：
   - **企业飞书运维/研发版**：执行 [setup_feishu_vm2.sh](deploy/enterprise-feishu/setup_feishu_vm2.sh) 与 [oak-dsh.service](deploy/enterprise-feishu/oak-dsh.service)，参考 [enterprise-feishu/.env.example](deploy/enterprise-feishu/.env.example) 配置环境，并在 DSH Web 中扫码绑定 `@xmanrui/dsh-im` 飞书机器人；
   - **哲学 / QQ 隔离版**：执行 [setup_vm2.sh](deploy/vm2-dsh/setup_vm2.sh)（后续升级执行 [upgrade_vm2.sh](deploy/vm2-dsh/upgrade_vm2.sh)），参考 `deploy/vm2-dsh/*.env.example` 配置并启用 `oak-qq` / `oak-mcp-philosophy`。
3. 通过主控制台 `/` 上传自有文档或目录增量同步，并按需接入飞书、贴吧、`dsh-aurabot-qq` 或自研网关。

---

## 六、全量自动化测试 / Test Suite

```sh
# 1. Python 全量回归（147 项：企业文档生命周期、FSRS 策略、混合检索、ACL/RBAC、预设隔离、压缩同步）
python -m unittest discover -s tests -p 'test_*.py' -v

# 2. Node 独立通道与斜杠授权、三层历史归档测试（32 项）
node --test tests/test_aurabot_philosophy_module.mjs tests/test_oak_qq_bridge.mjs tests/test_oak_qq_history.mjs
```

---

## 七、开源协议与安全声明

- 本项目采用 **[Apache License 2.0](LICENSE)** 开源协议，允许个人及企业自由使用、修改与商业分发，同时提供明确的专利授权条款。
- 所有示例配置均使用合成占位符与本地回环地址，严禁将真实 `.env`、`*.key`、`*.sqlite*` 提交到版本库（`tests/test_portal_and_rbac.py` 已内置防泄露静态扫描）。
- 如果本项目对你的企业知识库或智能体基础设施有所帮助，欢迎提交 Issue 与 Pull Request！
