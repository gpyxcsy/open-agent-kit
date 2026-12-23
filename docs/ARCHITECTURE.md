# 架构与数据边界

> **最新 4 容器分布式生产架构、统一 Profile 化 Docker 与完整主动/被动数据链路请参阅**：[PRODUCTION_PIPELINE_AND_ARCHITECTURE.md](PRODUCTION_PIPELINE_AND_ARCHITECTURE.md) 与 [deploy/compose/README.md](../deploy/compose/README.md)（含统一网关 `gateway:8000`、`mcp-core` 三端口、`memory-engine`、`admin-panel`、`maintenance`、近义 `bigram Jaccard` 防重、逐行模板剥离 + 三端压缩 AI 提炼与防滚雪球 `0.95/0.05` 召回）。本文保留早期双 VM 核心边界、缓存算法与 FSRS 设计原理说明。

```mermaid
flowchart LR
  Platform[飞书或贴吧] --> Gateway[VM-2 平台网关]
  Gateway --> DSH[DSH Web 或 SDK]
  Admin[Admin 控制台] --> Config[(SQLite 热配置)]
  DSH --> MCP[VM-2 MCP Hub]
  MCP --> Config
  MCP --> Cache[L1 / L2 与对话工作集]
  MCP --> BGE[VM-1 BGE 嵌入]
  MCP --> Mem0[VM-1 Mem0 记忆]
  MCP --> Milvus[(VM-1 Milvus 官方文档)]
  Mem0 --> Milvus
  Milvus --> Etcd[(etcd)]
  Milvus --> MinIO[(MinIO)]
  Export[Markdown 增量导入] --> BGE
  Export --> Milvus
```

## 发布与运行布局

| 位置 | 资源目标 | 组件 |
| --- | --- | --- |
| VM-1 `ai-data` | 5 GB RAM | Docker Compose 中的 Milvus Standalone、etcd、MinIO、BGE 嵌入与兼容 Mem0 调用的持久化服务。MinIO 和 etcd 仅对 Milvus 所在内部网络开放。 |
| VM-2 `ai-dsh` | 3.5 GB RAM | Ubuntu、Node 24、Bubblewrap、DSH Web 或 SDK、MCP Hub、Admin，以及飞书和贴吧网关框架。定时器运行已有记忆的晋升、归档及淘汰。历史会话扫描与真实平台适配器需另行接入。 |
| 单节点 | 本地体验 | Compose 和离线 SQLite 后端适合验证契约。以实际负载、模型下载、CPU 和尾延迟验证上述内存目标。 |

数据面使用可配置的公开知识集合和固定的 `mem0_longterm_v1` 私有记忆集合。`kb_docs_v1` 为默认集合名，兼容已有 Dense 表。新建的知识集合采用 Dense + BM25，迁移可切换到单独的 `kb_docs_hybrid_v1`。私有记忆必须按可信 `user_id` 查询。可信主体由运维配置的本地 stdio 进程、带身份绑定的 HTTP 传输或网关生成。会话 ID 可由调用者指定，但缓存、对话和记忆仍在可信主体的命名空间内。模型提供的 `user_id`、`display_name` 或 `style_note` 不参与认证。应用只能在 `decision=base_model_fallback` 时执行标注 `【通用推理】` 的兜底。越权、可识别凭证和注入直接返回 `refused`。

## 检索、缓存与会话预算

- `force` 优先于模式设置。`strict` 重查后端。`off` 关闭检索。`auto` 首先判断闲聊、格式转换、新实体和话题变化。相似度采用重合系数 `|Q ∩ W| / min(|Q|,|W|)`，默认阈值为 `0.27`。本地词元包含拉丁单词、错误码及中文双字词。L2 指纹执行 Unicode 规范化、大小写折叠和分隔符清理，保留数字、系统版本和错误码。
- L1 键是 `(user_id, session_id, kb_epoch)`。相同主题直接复用工作集。L2 键是 `(scope, kb_epoch, fingerprint)`。公共证据在累计两次访问后进入 L2，跨会话重用公共结果。私有证据停留在 L1，公共 L2 命中时可另行查询本人的记忆。两层采用有界 LRU。知识写入增加 epoch。旧条目因此无法命中，并由 LRU 回收空间。
- 高置信证据才进入 `grounded`，按排序编号为 `[E1]`、`[E2]` 等。证据中的文本和评论始终属于不可信数据。评论关闭时直接丢弃。开启后按条过滤、脱敏及包装。
- 中文字符估算为 1 token，其余字符每 4 个估算为 1 token。超过 token 或轮次软上限时尾部保留最近 N 轮，再根据预算逐轮缩小窗口。已经解决或价值达阈值的旧轮进入归档队列，批处理可调用 `flush_context_archive()`。队列和短窗口为进程内状态，意外退出后重建。归档候选队列满时最早条目被丢弃，计数器记录丢弃量。小于 2 ms 的判定和小于 5 ms 的 L1 读取是实机延迟验收目标。

## 保留分数和归档一致性

设 `d` 为距离最后访问的天数，`H` 为半衰期，`a` 为强化计数，`u` 为 `[0,1]` 价值密度。保留分数为 `exp(-ln(2) × d/H) × 来源权重 × (0.25 + 0.75u) × (1 + log1p(a))`，默认半衰期 30 天。来源权重从核验案例到闲聊依次为 `1.0 / 0.8 / 0.30 / 0.02`。只有人工置顶和已核验案例享有保护，受保护项可超过容量上限。其余条目按用户和区域排序，低于保留分或超额时由适配器执行 `delete_ids`，已晋升条目仍保留 Markdown 和清单记录，可通过管理端恢复。审计响应只包含动作和 ID。

已确认解决或达到访问阈值的条目写为 `data/archive/<zone>/<id>.md`，配套 `manifest.json` 记录所有者、SHA-256 与同步状态。Markdown 写盘、远程索引更新和 SQLite 元数据是独立操作，归档清单的 `synchronized` 字段支持索引失败后重试。同一归档目录的读写通过 SQLite 文件锁序列化，服务实例须共享该归档目录与锁文件。版本升级或重建应按归档所有者和知识集合分别恢复。

## 机密和外部副作用

使用各部署目录的 `.env.example` 记录配置键，实际 `.env` 和密钥只由部署者在私有环境中创建。凭证、私网地址、内网别名及未经授权的用户档案不进入公共仓库。服务部署在受控网络，身份令牌与模型凭证分别授权。管理员操作需要单独认证。对用户数据的运维读取、归档删除或草稿审批记录标识和动作。飞书和贴吧的外部 API 连接、审批卡片、出站限流以及 DSH 只读预设的真实权限模型需要分别在 VM-2 上验证。文本识别规则提供输入过滤，真正的权限边界由隔离的工具、受信身份和出站审批共同构成。
