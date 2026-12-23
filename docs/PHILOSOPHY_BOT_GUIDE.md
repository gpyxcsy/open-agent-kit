# 哲学机器人部署与语料运维

> **2026-12-23 更新提示（Git `main`：`2b4ab93`）**：VM135 现已切换为 **4 容器 `oak-prod` + 统一网关 `gateway:8000`**（`oak-mcp-philosophy :8073` 由 `oak-prod-mcp-core-1` 承载，QQ 与贴吧统一经 `http://127.0.0.1:8000/mcp/philosophy` 访问，上下文压缩与记忆提炼统一收口到 `vibeai / gpt-6.2-sol` + `UNIFIED_EXTRACT_SYSTEM`）。贴吧已上线：公平轮转、冷却前置跳过、nested `〈〉` 书名号、DSH 压缩 v4、**`tieba_user_notes`/`tieba_user_history` 吧友历史识别**、**手动「跳过冷却立即跑」**、**`SESSION_LOCKED` 临时会话自动回退**、**`maxThreadAgeDays` 防挖坟**、**单轮读帖预算与配置缓存防烧卡**、**`@`/楼中楼关闭自动跳过**与 **2×2 对称设置页**。最新全景图见 [PRODUCTION_PIPELINE_AND_ARCHITECTURE.md](PRODUCTION_PIPELINE_AND_ARCHITECTURE.md)。

正统马克思主义学者预设与蓝鲸女仆「大肥鱼·哲学版」共同围绕马克思、恩格斯、列宁的原著和辩证唯物主义、历史唯物主义展开。理论事实与原著观点以本地哲学知识库（`philosophy_chunks_v1`）为绝对核心；个人设定与讨论结论以 OAK 长期记忆（`oak_memory_*`、`/记住`、`/回忆`）承担，QQ 原生社交记忆关闭，业务状态由独立 OAK QQ 服务管理。严肃模式（`/严肃`）下按 `[E1]`、`[E2]` 逐条对应证据，区分原文、编者按、脚注与评论，只有工具返回 `decision=base_model_fallback` 且 `allow_base_model=true` 才允许补充 `【通用推理】`。

## 双 VM 拓扑与技术原理

```mermaid
flowchart TB
  subgraph QQ[QQ 渠道入口]
    User[QQ 群 / 私聊] --> NapCat[NapCat / SnowLuma<br/>OneBot v11 正向 WS]
  end

  subgraph VM2[VM-2 应用节点 · DSH + Aurabot + OAK MCP]
    NapCat <-->|ws://127.0.0.1:3001| Aurabot[Aurabot v1.3.2<br/>dsh-aurabot-qq]
    AuraMem -->|提供人设| Persona[OAK persona.md<br/>日常女仆 / 严肃大姐姐]
    Aurabot -->|加载最小适配层| OakMod[oak-philosophy/index.mjs<br/>消息 / 会话 / 命令转发]
    OakMod <-->|本机 socket| AuraMem
    Aurabot <-->|本机 socket| AuraMem[独立 oak-qq.service<br/>人设 / 队列 / 历史归档]
    Aurabot <-->|DSH 会话与压缩| DSH[DSH Runtime :3080<br/>oak-no-web 全局禁网守卫]
    AuraMem -->|POST /mcp 127.0.0.1:8073| PhilMCP[oak-mcp-philosophy :8073<br/>OAK_DOCS_COLLECTION=philosophy_chunks_v1]
    DSH -->|运维 / 公开工具| OpsMCP[oak-mcp :8071 / public :8072]
    PhilMCP --> PhilSQL[(philosophy/memory.sqlite<br/>& archive/*.md)]
    Caddy[Caddy TLS + Authelia RBAC] --> DSH
    Caddy -->|/aurabot/* 仅 admins| Aurabot
    Caddy --> Admin[oak-admin :8080]
  end

  subgraph VM1[VM-1 数据节点 · Docker Compose]
    PhilMCP -->|Dense+BM25 RRF| Milvus[(Milvus Standalone :19530<br/>philosophy_chunks_v1 只读<br/>mem0_longterm_v1 记忆)]
    PhilMCP -->|嵌入 & Cross-Encoder 精排| BGE[BGE Server :8081<br/>bge-small-zh-v1.5 + bge-reranker-v2-m3]
    PhilMCP -->|推理关闭向量同步| Mem0[mem0-api :8082]
    Mem0 --> Milvus
    Milvus --> Etcd[(etcd)]
    Milvus --> MinIO[(MinIO)]
  end
```

### 核心组件与技术机制

| 组件 / 层 | 职责与技术原理 |
| --- | --- |
| **VM-1 数据节点** | Docker Compose 运行 `etcd`、`minio`、`milvus-standalone`、`bge-server`（`:8081` 离线加载 `bge-small-zh-v1.5` 与 `bge-reranker-v2-m3`）与 `mem0-api`（`:8082`）。`philosophy_chunks_v1` 为哲学专用混合集合（512 维 HNSW/IP + Milvus 原生 `jieba` BM25 + `RRFRanker(k=60)`），对哲学 MCP 授只读身份；`mem0_longterm_v1` 存长期记忆向量。 |
| **VM-2 哲学 MCP（`:8073`）** | 运行独立进程 `oak-mcp-philosophy.service`，指向 `OAK_DOCS_COLLECTION=philosophy_chunks_v1` 与 `OAK_DATA_DIR=/var/lib/open-agent-kit/philosophy`。`include_memory_in_rag=False` 保证哲学查书不混入私人记忆；`memory_remember` / `memory_recall` 支持 `deep=True`（`verified_case` 置顶保护、90 天初始半衰期、2.0x 强化绕过 12h 冷却、2400 token 扩招）。 |
| **Aurabot + `oak-philosophy` 模块** | Aurabot（`dsh-aurabot-qq`，可从上游 `aureth-labs/dsh-aurabot-qq` 安装并配合仓库内插件扩展）管理 QQ 网关与多模态对话；`oak-philosophy` 模块负责：<br>1. **双模态规则隔离**：`persona`/`rules` 只挂 `COMMON` 公共红线，`CASUAL`（可爱蓝鲸女仆 + `\|\|\|` 短气泡）与 `SERIOUS`（认真大姐姐学者 + `[E1]`/`[E2]` + 双页码）只在 `prompt` 钩子按会话动态注入；<br>2. **硬命令与强制召回**：主人私聊与全主人群轮次支持 `/记住`、`/回忆`、`/提炼`（`deep=True`），并在命中回忆词/理论词/反驳任务时代码前置强制召回 OAK 记忆；<br>3. **压缩闭环同步**：监听 `compaction/summary`（DSH 压缩线建议 `0.45` / 保留 `0.08`），自动将压缩摘要双写进 OAK SQLite + VM-1 Mem0 向量库，并预召回供下一轮使用；<br>4. **唯一长期记忆底座**：关闭 Aurabot 自带 `memory` 模块，隐藏模块市场与外部作者页（可应用 [aurabot-customizations.patch](../deploy/vm2-dsh/aurabot-customizations.patch)），统一由 OAK 长期记忆与哲学知识库承担全部记忆与检索。 |
| **禁网与安全边界** | `oak-no-web` 守卫在原生与 PTC 层拦截 `web_search`/`web_fetch`/`exa_search`/`exa_fetch`；`oak-philosophy` 的 `reply` 钩子剥离外部 URL；所有 QQ 记忆与命令权限由后端程序和会话发送者集合校验，模型无法伪造身份或突破权限。 |

## 新增语料：Web 一键上传 & CLI 增量追加

1. **Web 管理台一键上传（最简单）**：
   - 登录 Admin 门户（如 `https://oak.<node>/`），进入页面新增的 **「哲学入库（PHILOSOPHY CORPUS）」** 板块。
   - 选择本地 `.docx` / `.epub` / `.pdf` / `.md` / `.txt` 文件（TXT/MD 可顺便填书名、作者、版次），点击 **「上传并清洗入库」**。
   - 后端接口 `POST /api/philosophy/upload`（仅 `admin` 权限可用）会自动完成：文本抽取 → 去水印/去广告/去页码孤行 → 按 400 BGE token 切片 → 调 VM-1 BGE 算向量 → **仅追加/更新写入 `philosophy_chunks_v1` 并保留原有 282+ 本全部经典索引（`prune_missing=False`）** → 自动递增 `kb_epoch` 刷新缓存。
2. **命令行批量增量追加**：如果一次新增整批文件，把新文件放进单独文件夹后加上 `--append-only` 参数，同样只追加/更新而不删除原有书库：
   ```sh
   python -m pipelines.philosophy_ingest --source-dir ./extra_books --out-md-dir ./extra_md --chunks-jsonl ./extra_chunks.jsonl --collection philosophy_chunks_v1 --manifest /var/lib/open-agent-kit/philosophy/philosophy_manifest.json --ingest --append-only
   ```

## 清洗、审计与导入（本地离线完成，禁止上传语料）

> **注意**：原著 PDF/DOCX/EPUB、切片 JSONL、向量库数据和个人密钥属于私有运行资产，**严禁提交进 Git 仓库**（已由 `.gitignore` 和 `test_release_tree_has_no_credentials_or_internal_endpoints` 测试拦截）。

从仓库根目录执行。`--source-dir` 指向已获授权的原著或导出目录，选择独立的输出与审计目录：

```powershell
python -m pipelines.philosophy_ingest --source-dir .\corpus --out-md-dir .\data\philosophy\md --chunks-jsonl .\data\philosophy\chunks.jsonl --max-files 5 --dry-run
python -m pipelines.philosophy_ingest --source-dir .\corpus --out-md-dir .\data\philosophy\md --chunks-jsonl .\data\philosophy\chunks.jsonl
```

- DOCX 按段落、样式和章节号组织，脚注在首次引用段落后提取。EPUB 优先按 OPF spine、其次按 NCX 顺序读取。PDF 保留文件内从 1 开始的实际页序。纯扫描、文字过少或检测到乱码的页列入 `ocr_pending_report.json`，复核或 OCR 后再重新导入。Markdown 与 TXT 按 UTF-8、GB18030 依次尝试解码。
- 清洗移除常见广告、导流水印和页码孤行，执行 NFKC 与共享的不安全文本规则。成功抽取的同目录同 stem DOCX 优先于 PDF，规范化正文哈希用于去除不同文件名下的重复版本。
- JSONL 每条记录的 `text` 带有出处头与资料类型标记，完整字段包括稳定的 `chunk_id`、`work_id`、作者、书名、版次、页序、印刷页、段落顺序、类型和相对源路径。分块器按每个完整切片最多 400 个 BGE token 执行，出处也占用预算。
- `pdf_page` 是 PDF 实际页序，`printed_page` 是文件明确提供的数字页标或可识别的页边孤行。缺失页码/作者/版本时分别标记“未标页章”“作者未标”“版本未标”。文本源可在开头写 `书名：…`、`作者：…`、`版本：…` 补齐。
- 长期运行使用固定全量语料根和 manifest，让删除、变更、增量和缓存版本跟踪同一快照。

审核通过后，配置 `MILVUS_URI`、专用写入身份、`BGE_EMBEDDINGS_URL` 和 `OAK_DATA_DIR` 后导入 VM-1：

```powershell
python -m pipelines.philosophy_ingest --source-dir .\corpus --out-md-dir .\data\philosophy\md --chunks-jsonl .\data\philosophy\chunks.jsonl --collection philosophy_chunks_v1 --manifest .\data\philosophy\philosophy_manifest.json --ingest
```

## 从零安装与部署步骤（脱敏模板）

### 1. 准备 VM-1 数据节点（5 GiB+ RAM）
1. 在 VM-1 进入 `deploy/vm1-data`，复制 `.env.example` 为私有 `.env`，填入自定义密码与随机 token（绑定私有内网/隧道 IP，勿暴露公网）。
2. 提前拉取/缓存离线模型 `BAAI/bge-small-zh-v1.5` 与 `BAAI/bge-reranker-v2-m3` 到 `bge_model` 卷。
3. 启动服务：
   ```sh
   docker compose up -d --build etcd minio milvus-standalone bge-server
   # 配置 Milvus 角色权限后启动 mem0-api
   docker compose up -d --build mem0-api
   ```

### 2. 准备 VM-2 应用节点基础环境与服务（3.5 GiB+ RAM）
1. 在 VM-2 克隆本仓库到 `/opt/open-agent-kit`，运行基线安装脚本：
   ```sh
   sudo bash /opt/open-agent-kit/deploy/vm2-dsh/setup_vm2.sh
   ```
2. 按 [deploy/vm2-dsh/.env.example](../deploy/vm2-dsh/.env.example) 与 [deploy/vm2-dsh/philosophy.env.example](../deploy/vm2-dsh/philosophy.env.example) 在 `/etc/open-agent-kit/` 创建私有 `open-agent-kit.env` 与 `philosophy.env`（`chmod 0600`），分别指向 VM-1 的 Milvus / BGE / Mem0 地址及独立 token，并在 `/var/lib/open-agent-kit/philosophy` 创建哲学专用数据目录（属主 `open-agent-kit`）。
3. 复制 [oak-mcp-philosophy.service](../deploy/vm2-dsh/systemd/oak-mcp-philosophy.service) 到 `/etc/systemd/system/`，然后启动全部后端服务：
   ```sh
   sudo systemctl daemon-reload
   sudo systemctl enable --now oak-mcp.service oak-mcp-public.service oak-mcp-philosophy.service oak-admin.service oak-maintenance.timer
   ```

### 3. 配置模型中转站与凭证（便携切换）
1. 参考 [deploy/vm2-dsh/provider.patch.yml.example](../deploy/vm2-dsh/provider.patch.yml.example) 在 DSH web profile 的 `cordis.patch.yml`（或 `/etc/open-agent-kit/oak-provider.yml`）中配置中转站 `baseURL`、模型列表及 `apiKeyEnv`（支持同时配置多个 provider）。
2. 将中转站 API Key 单独保存在 `/etc/open-agent-kit/<provider>.key`（`0600`），通过 systemd `LoadCredential` + 包装脚本注入环境变量后启动 `oak-dsh`。日后更换 Key 只需替换密钥文件并 `systemctl restart oak-dsh`；更换中转站可直接在 `cordis.patch.yml` 修改或于面板切换。

### 4. 安装 Aurabot + NapCat 与 `oak-philosophy` 哲学女仆模块（路线 B）
1. 在 DSH Web profile 中安装并启用 `dsh-aurabot-qq`（v1.3.2+，参考 [Aurabot 插件安装与配置说明](https://github.com/aureth-labs/dsh-aurabot-qq)）以及前置的 NapCat / SnowLuma OneBot v11 网关。
2. 使用独立 OAK QQ 服务管理人设、记忆提炼与历史归档；Aurabot 仅装轻量接口，不再把完整人设、提炼数据库或 MCP 凭证放进 QQ 模块。已有部署按 [OAK QQ 隔离迁移](OAK_QQ_ISOLATION.md) 执行一致性备份、准备和切换。仓库人设模板位于 `aurabot-personas/phil-maid.md`，运行时存入 OAK 私有目录。
3. 启动 `oak-dsh.service`（如启用 Caddy + Authelia 门户，参考 [Caddyfile](../deploy/vm2-dsh/portal/Caddyfile) 与 [oak-dsh.portal.dropin.example](../deploy/vm2-dsh/systemd/oak-dsh.portal.dropin.example) 确保 `/aurabot/*` 受管理员身份保护）。
4. 进入 Aurabot 管理面板（`/aurabot/`）：
   - **连接**：对接 NapCat OneBot v11 WS，填好机器人 QQ、主人 QQ 与允许的私聊/群白名单；
   - **人格**：选择 **「大肥鱼·哲学版（phil-maid）」**；
   - **扩展模块**：确认 **「OAK QQ 接口（oak-philosophy）」** 已启动；MCP 凭证保存在独立 OAK 服务的环境文件中，业务设置在其私有配置中，QQ 面板不再保存这些设置；
   - **模型 → 会话压缩**：建议将压缩线设为 **`45%`**（`0.45`）、保留原文设为 **`8%`**（`0.08`），保存后重启 `oak-dsh` 生效；如需要隐藏内置 `memory`、模块市场与外部作者展示页，可在 `dsh-aurabot-qq` 目录应用 `git apply /opt/open-agent-kit/deploy/vm2-dsh/aurabot-customizations.patch`（并在面板或 `config.json` 中保持 `modules.memory.enabled = false`、`memory.enabled = false`）。

### 5. QQ 群与私聊日常操作命令（仅程序验证的主人可用）
- `/模式`（`/mode`）：查看当前聊天是 `casual`（可爱蓝鲸女仆）还是 `serious`（认真大姐姐学者），以及当前持续反驳任务数。
- `/严肃`（`/serious`、`/学者`）与 `/日常`（`/casual`、`/女仆`）：按聊天独立切换形态，互不影响其他群或私聊。
- `/反驳 @目标 论点`（`/refute`、`/怼`）：在群里真实 `@目标` 或引用目标发言后发送，锁定对象持续自动唤醒拆台；不带目标则按理论关键词巡逻唤醒。
- `/停`（`/stop-refute`、`/收工`）：清空当前聊天的持续反驳任务。
- **群聊半小时频率限制**：默认每个群每 30 分钟内非主人触发最多回复 `5` 次（可在独立 OAK QQ 配置的 `halfHourReplyLimit` 调整，`0` 表示关闭）；只要主人在该群开口聊天，就会立即解除上限并重新开始 30 分钟计时。可用 `/模式` 查看当前群 `本半小时已回 X/5 次`。
- `/记住 <内容>`（`/remember`、`/记`）：以 `deep=True` 深度写入 OAK（`verified_case` 置顶保护、90 天初始半衰期、同步 VM-1 Milvus 向量库），不再向 Aurabot 原生记忆留痕。
- `/回忆 <关键词>`（`/recall`、`/查记忆`）：以 `deep=True` 深度召回 OAK 记忆（2400 token 预算、`2.0x` 半衰期强化）并自动注入下一轮对话。

## 路线 A：DSH Web、SDK 和渠道（无 Aurabot 时）

1. 在 VM-2 用哲学专用环境启动私有 MCP（`:8073`）。
2. Web 侧启用仓库 Bundle，在新会话选择“正统马克思主义学者”。独占 Web 实例可通过 `OAK_WEB_USER_ID` 指定可信主体。Admin 侧可将 `active_persona` 设为 `orthodox_marxist`，供 `Gateway` 自动映射为 SDK 的 `orthodox-marxist`。
3. QQ 部署适配器验签并使用真实的平台主体检查 `ConfigStore.is_channel_authorized(user_id, 'qq')`，授权后传给受信代码中的 `gateway.run('qq', user_id, text, preset='orthodox-marxist')`。
4. 用“商品的二重性是什么”“物质第一性如何理解”检查真实返回的文献类型与定位，并用常规运维问题验证未串库。

## 禁用联网搜索与网页抓取

`orthodox-marxist` 与 Aurabot 哲学实例在 Web、SDK 与插件层都禁止调用联网搜索、网页抓取及借用其他工具绕过，禁止引用外部网址。事实论证采用本地知识库返回的 `[E1]` 等证据。只有 MCP 返回 `decision=base_model_fallback` 且 `allow_base_model=true` 时才可给出标记为 `【通用推理】` 的推演。

部署使用三层补丁，均在仓库的 [`open-agent-kit` Bundle](../dsh-bundle/open-agent-kit/) 中。显式启动时按下表追加 `--patch`，并把禁网补丁放在其他部署补丁之后：

| DSH profile | 必须加载的禁网补丁 |
| --- | --- |
| `web` | `no-web.patch.yml`、`no-web-host.patch.yml`、`no-web-presets.patch.yml` |
| `headless`、`sdk` | `no-web.patch.yml`、`no-web-host.patch.yml` |
| `sdk-minimal` | `no-web.patch.yml`，渠道 worker 已加载。该 profile 的出厂配置没有联网后端或 `tool-web`。 |

- 通用补丁注册全局执行守卫，拒绝 `web_search`、`web_fetch`、`exa_search`、`exa_fetch`。
- 主机补丁关闭 `tool-web` 与三个内置搜索／抓取后端。
- Web 补丁为 `standard`、`ptc`、`cordis`、`minimal` 设置禁网规则并关闭存在的预设 `tool-web`。

仓库测试的语料、渠道消息和检索后端均使用离线合成样本。生产导入、真实 QQ 验签适配器及渠道联调由部署环境完成。
