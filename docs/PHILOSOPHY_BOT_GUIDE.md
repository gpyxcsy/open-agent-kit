# 哲学机器人部署与语料运维

正统马克思主义学者预设以马克思、恩格斯、列宁的原著和辩证唯物主义、历史唯物主义为依据。它从具体矛盾与历史条件切入，辨析概念、不同理论的论证及其条件。引用时逐条对应检索返回的 `[E1]`、`[E2]`，区分原文、编者按、脚注与评论。缺少一手依据时明确说明，只有工具返回 `decision=base_model_fallback` 且 `allow_base_model=true` 才能使用 `【通用推理】`。

## 双 VM 架构

| 节点 | 服务和数据边界 |
| --- | --- |
| VM-1 数据节点 | 为 `philosophy_chunks_v1` 提供 Milvus Dense + BM25、BGE 嵌入与重排。为哲学 MCP 分配仅可查询该集合的身份，为导入任务分配独立的写入身份。常规库沿用原有集合与身份。 |
| VM-2 应用节点 | 运行 DSH Web、Admin、SDK 和渠道网关。哲学 MCP 作为独立监听进程运行，使用 `OAK_DOCS_COLLECTION=philosophy_chunks_v1`、独立的 `OAK_DATA_DIR`、专用 MCP 令牌及共同指向 VM-1 的配置。 |

哲学专用 MCP 的 `smart_rag_query` 只读取哲学文档集合。认证后仍可单独调用 `memory_recall` 和 `distill_and_promote`。为哲学 MCP 使用独立数据目录，保留默认的本地 SQLite 私有记忆，或给它配置独立的 Mem0 租户。常规 MCP 的集合选择与进程配置按原有部署管理。

## 清洗、审计与导入

从仓库根目录执行。`--source-dir` 可以是已获授权的原著目录或导出目录。选择一个专用的 Markdown 输出目录，并把 JSONL 与 OCR 待办报告放在同一审计目录。

```powershell
python -m pipelines.philosophy_ingest --source-dir .\corpus --out-md-dir .\data\philosophy\md --chunks-jsonl .\data\philosophy\chunks.jsonl --max-files 5 --dry-run
python -m pipelines.philosophy_ingest --source-dir .\corpus --out-md-dir .\data\philosophy\md --chunks-jsonl .\data\philosophy\chunks.jsonl
```

- DOCX 按段落、样式和章节号组织，脚注在首次引用段落后提取。EPUB 优先按 OPF spine、其次按 NCX 顺序读取。PDF 保留文件内从 1 开始的实际页序。纯扫描、文字过少或检测到乱码的页列入 `ocr_pending_report.json`，复核或 OCR 后再重新导入。Markdown 与 TXT 按 UTF-8、GB18030 依次尝试解码。
- 清洗移除常见广告、导流水印和页码孤行，执行 NFKC 与共享的不安全文本规则。成功抽取的同目录同 stem DOCX 优先于 PDF，规范化正文哈希用于去除不同文件名下的重复版本。
- JSONL 每条记录的 `text` 带有出处头与资料类型标记，完整字段包括稳定的 `chunk_id`、`work_id`、作者、书名、版次、页序、印刷页、段落顺序、类型和相对源路径。现有分块器按每个完整切片最多 400 个 BGE token 执行，出处也占用预算。使用本地缓存的 BGE tokenizer，缺失时采用保守 UTF-8 字节上界。
- `pdf_page` 是 PDF 实际页序，`printed_page` 是文件明确提供的数字页标或可识别的页边孤行，审校时核对原件。没有可信页码或章节时标记“未标页章”。作者或版本缺失时标记“作者未标”或“版本未标”。文本源可在开头写 `书名：…`、`作者：…`、`版本：…` 补齐。
- `--dry-run` 只计算统计。`--max-files` 可用于抽样，配合 `--ingest` 时保留批次外的旧索引。长期运行使用固定全量语料根和 manifest，让删除、变更、增量和缓存版本跟踪同一快照。

审核通过后，在导入进程配置 `MILVUS_URI`、专用写入身份、`BGE_EMBEDDINGS_URL` 和与哲学 MCP 一致的 `OAK_DATA_DIR`。使用 `--ingest` 才建立远端连接，写入的是 JSONL 同一组切片和主键。同步更新独立 manifest 并递增缓存版本。

```powershell
python -m pipelines.philosophy_ingest --source-dir .\corpus --out-md-dir .\data\philosophy\md --chunks-jsonl .\data\philosophy\chunks.jsonl --collection philosophy_chunks_v1 --manifest .\data\philosophy\philosophy_manifest.json --ingest
```

## DSH Web、SDK 和渠道

1. 在 VM-2 用哲学专用环境启动私有 MCP。`MCP_HTTP_TOKEN` 与 DSH 客户端的 `OAK_PHILOSOPHY_MCP_TOKEN` 对应，`OAK_PHILOSOPHY_MCP_URL` 指向该服务。按部署模式设置可信固定主体或 `MCP_TRUST_HTTP_IDENTITY=1`。可信头只由网关在认证后生成。

   ```sh
   OAK_DOCS_COLLECTION=philosophy_chunks_v1 uvicorn mcp_hub.mcp_server:create_app --factory --host 127.0.0.1 --port 8073
   ```

2. Web 侧启用仓库 Bundle，在新会话选择“正统马克思主义学者”。独占 Web 实例可通过 `OAK_WEB_USER_ID` 指定可信主体。Admin 侧可将 `active_persona` 设为 `orthodox_marxist`，供 `Gateway` 自动映射为 SDK 的 `orthodox-marxist`。SDK 进程通过哲学专用地址连接。
3. QQ 接入时，由部署适配器验签并使用真实的平台主体检查 `ConfigStore.is_channel_authorized(user_id, 'qq')`，授权后传给受信代码中的 `gateway.run('qq', user_id, text, preset='orthodox-marxist')`。授权策略应由服务端配置。飞书可以采用同样的经授权路由，现有通用飞书 worker 仍用 `channel-chat`。按平台和主体稳定划分会话。外部用户部署应使用独立 SDK 进程及其工具约束，授权范围按渠道单独配置。
4. 用“商品的二重性是什么”“物质第一性如何理解”检查真实返回的文献类型与定位，并用常规运维问题验证未串库。把同一版次、页码或章节与源文件、JSONL 对照后再对外开放。

## 禁用联网搜索与网页抓取

`orthodox-marxist` 在 Web 和 SDK 都禁止调用联网搜索、网页抓取及借用其他工具绕过，禁止引用外部网址。事实论证采用本地知识库返回的 `[E1]` 等证据。只有 MCP 返回 `decision=base_model_fallback` 且 `allow_base_model=true` 时才可给出标记为 `【通用推理】` 的推演。其他仓库预设也遵守禁止联网搜索、抓取和引用外部网址的规则。

部署使用三层补丁，均在仓库的 [`open-agent-kit` Bundle](../dsh-bundle/open-agent-kit/) 中。显式启动时按下表追加 `--patch`，并把禁网补丁放在其他部署补丁之后。使用该 Bundle 安装的 Web profile 会加载这三层，systemd 服务和 Portal 示例则直接通过启动参数加载，避免在同一 Web 实例中重复装载这两套入口。

| DSH profile | 必须加载的禁网补丁 |
| --- | --- |
| `web` | `no-web.patch.yml`、`no-web-host.patch.yml`、`no-web-presets.patch.yml` |
| `headless`、`sdk` | `no-web.patch.yml`、`no-web-host.patch.yml` |
| `sdk-minimal` | `no-web.patch.yml`，渠道 worker 已加载。该 profile 的出厂配置没有联网后端或 `tool-web`。 |

- 通用补丁注册全局执行守卫。即使有预设或后装插件注册同名工具，原生执行器和 PTC 子调用也会拒绝 `web_search`、`web_fetch`，以及 `exa_search`、`exa_fetch`。
- 主机补丁关闭 `tool-web` 与三个内置搜索／抓取后端。保留无联网后端的 `ctx.web` 服务供网页设置读取 provider 列表。仅禁用后端会让工具在部分情况下仍出现在模型工具清单中，因此也关闭工具插件。
- Web 补丁为 `standard`、`ptc`、`cordis`、`minimal` 设置禁网规则并关闭存在的预设 `tool-web`。DSH `0.2.2-rc.5` 会整体替换预设配置，升级 DSH 时须对照新版本内置预设核查这里的插件清单。重新部署后请使用新会话验证。

可从仓库根目录以 CLI 检查组合结果，例如 `dsh --profile headless --patch dsh-bundle/open-agent-kit/no-web.patch.yml --patch dsh-bundle/open-agent-kit/no-web-host.patch.yml --dump-config`。Web 检查应确认主机与预设各自的 `tool-web` 已禁用，SDK Minimal 则应有 `oak-no-web` 守卫且没有内置联网插件。此配置控制 DSH 搜索和抓取工具，运行环境的任意公网出站连接应由部署网络策略管理。模型 API、已授权 MCP 和渠道适配器按自身部署配置连接。

仓库测试的语料、渠道消息和检索后端均使用离线合成样本。生产导入、真实 QQ 验签适配器及渠道联调由部署环境完成。
