# @local/dsh-session-delete

为 OAK 的 DSH Web 侧边栏会话右键菜单增加「删除会话」功能：
- 与内置「归档」不同，确认后会永久移除磁盘上的会话日志（`sessions/*/<sessionId>`）、投影缓存（`storages/session_projcache/sessions/<sessionId>.json`）、回退快照（`rewind-snapshots/<sessionId>`）以及 `workspace.json` 中的成员/归档/置顶记录。
- 严格校验 `sessionId` 格式与路径边界，需 `confirm: true` 方可执行。
- 仅面向已通过 DSH 鉴权的 owner Peer 暴露 `/api/dsh-session-delete/v1/*` 路由。
