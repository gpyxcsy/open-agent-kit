# OAK 统一 Docker Compose 编排

本目录提供一份按 Compose profile 启停的学习和维护入口。现有生产目录保持原样，线上 VM135、VM134 和云端服务不需要连接，也不会被这份文件自动修改。

## 第一次启动

```bash
cd deploy/compose
cp .env.example .env
# 编辑 .env，至少填写四个核心令牌
docker compose up -d
```

默认启动 `gateway`、`admin-panel`、`mcp-core`、`memory-engine` 和 `maintenance`。默认只有 gateway 映射到 `${OAK_BIND_IP:-127.0.0.1}:8000`。

## 四种常用场景

### ① 最简核心 SQLite 版

向量变量留空，使用本地 SQLite 数据目录。

```bash
docker compose up -d
```

### ② 单机全套，包含向量底座

在 `.env` 中填写底座密钥和以下同机地址，然后启动 vector profile。

```dotenv
MILVUS_URI=http://milvus-standalone:19530
BGE_EMBEDDINGS_URL=http://bge-server:8080/v1/embeddings
BGE_RERANK_URL=http://bge-server:8080/v1/rerank
MEM0_URL=http://mem0-api:8080
OAK_ALLOW_INTERNAL_IPS=1
```

```bash
docker compose --profile vector up -d
```

BGE 镜像默认 `HF_HUB_OFFLINE=1`，首次使用必须预先准备模型缓存。创建项目卷后，用可联网的一次性容器下载模型到同一个 `bge_model` 卷。此步骤只在部署主机手动执行。

```bash
docker compose --profile vector build bge-server
docker compose --profile vector run --rm --no-deps -e HF_HUB_OFFLINE=0 bge-server \
  python -c "from sentence_transformers import SentenceTransformer; SentenceTransformer('BAAI/bge-small-zh-v1.5', cache_folder='/model')"
```

启用 rerank 时还需准备 `BAAI/bge-reranker-v2-m3` 模型。启动前核对内存容量与原数据底座部署文档。

### ③ 多机部署（数据节点 + 核心节点，同一份 Compose）

这组 Compose 不依赖 SSH 免密，也没有 Master 节点。**每台机器使用同一份 `deploy/compose/docker-compose.yml`**：由命令行决定“本机起谁”，由 `.env` 决定“找谁”。

- **数据节点（如 VM134 `11.0.1.134`）**：显式只启动 `vector` 的 5 个服务（避免误起默认核心）：
  ```bash
  DATA_BIND_IP=11.0.1.134 docker compose --profile vector up -d etcd minio milvus-standalone bge-server mem0-api
  ```
- **核心节点（如 VM135 `11.0.1.135`）**：在 `.env` 把 `MILVUS_URI`、`BGE_EMBEDDINGS_URL`、`BGE_RERANK_URL`、`MEM0_URL` 指向 `11.0.1.134` 并填写对应令牌，然后启动默认核心：
  ```bash
  docker compose up -d
  ```

### ④ QQ、贴吧和 Portal 全量版

先按需准备 `Caddyfile` 和 Authelia 配置，再启动全部 profile。

```bash
docker compose --profile vector --profile qq --profile tieba --profile portal up -d
```

QQ sidecar 需要 `OAK_QQ_OWNER` 才能首次生成配置。贴吧服务默认只映射本机 `8075`，供本机 `dsh-tieba-dive` 调用。

## 组件总表

| 服务 | 类型 | 容器监听 | 默认对外暴露 |
| --- | --- | --- | --- |
| gateway | OAK 自研 | 8000 | `127.0.0.1:8000` |
| admin-panel | OAK 自研 | 8080 | 否，仅 oak-net |
| mcp-core | OAK 自研 | 8071/8072/8073 | 否，仅 oak-net |
| memory-engine | OAK 自研 | 8074 | 否，仅 oak-net |
| maintenance | OAK 自研 | 进程心跳 | 否 |
| etcd | 官方镜像 | 2379 | 否 |
| minio | 官方镜像 | 9000 | 否 |
| milvus-standalone | 官方镜像 | 19530 | 回环映射，可改 `DATA_BIND_IP` |
| bge-server | OAK 镜像构建 | 8080 | 回环映射 8081 |
| mem0-api | OAK 镜像构建 | 8080 | 回环映射 8082 |
| oak-qq | OAK 自研 | Unix socket | 否 |
| oak-tieba-mem | OAK 自研 | 8075 | 回环映射 |
| caddy | 官方镜像 | 80/443 | 按 portal 配置对外 |
| authelia | 官方镜像 | 9091 | 否，仅 oak-net |

所有服务连接内部 `oak-net` bridge 网络。默认核心数据保存在 `oak_data`，可选服务使用独立命名卷。

## 数据卷备份与恢复

查看卷列表：

```bash
docker volume ls --filter name=open-agent-kit-unified
```

备份任意卷到当前目录：

```bash
docker run --rm -v open-agent-kit-unified_oak_data:/data -v "$PWD:/backup" alpine \
  tar czf /backup/oak_data.tgz -C /data .
```

恢复时先停止使用该卷的服务，再执行：

```bash
docker run --rm -v open-agent-kit-unified_oak_data:/data -v "$PWD:/backup" alpine \
  sh -c 'rm -rf /data/* && tar xzf /backup/oak_data.tgz -C /data'
```

对 `oak_qq_data`、`tieba_mem_data`、`milvus_data`、`mem0_data`、`etcd_data`、`minio_data`、`bge_model`、`caddy_data`、`caddy_config` 和 `authelia_data` 使用相同方式备份。生产恢复前应先保留一份当前卷快照。

## 为什么暂时不上 Kubernetes

这套服务当前主要面向单机和少量固定主机。Compose profile 已经能表达启停边界、内部网络和持久化卷，配置成本低、学习路径短，也不会引入控制面、存储类、入口控制器和集群升级等额外依赖。主机数量和服务调度需求增长到需要自动故障转移、滚动发布和集群级密钥治理时，再评估 Kubernetes 更合适。

## 与现网的关系

本目录是新增入口，不替换以下现有文件：

- `deploy/single-node/docker-compose.yml`
- `deploy/vm1-data/docker-compose.yml`
- `deploy/vm2-dsh/docker-compose.prod.yml`

现网部署仍按原命令运行。新编排仅在用户明确进入 `deploy/compose` 并执行 Compose 命令时生效。
