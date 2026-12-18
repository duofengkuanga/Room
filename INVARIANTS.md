# Room 核心工程不变量（INVARIANTS）

本文档记录 Room 的核心安全、一致性与边界不变量，并与源码及自动化测试直接绑定。修改相关逻辑前必须确认不变量不被破坏；验证方式包括运行对应单测以及临时变异自检（Mutation Self-Check）。

| ID | 不变量 | 权威源码 | 守卫测试 |
| --- | --- | --- | --- |
| I-1 | **Never Claude Code**：任何路径、环境变量、转接声明（`ROOM_VIA`）、适配器注册及二进制链接均永久拒绝 Claude Code | [lib/identity.mjs](lib/identity.mjs), [lib/host-registry.mjs](lib/host-registry.mjs) | [test/room.test.mjs](test/room.test.mjs), [test/boundary.test.mjs](test/boundary.test.mjs) |
| I-2 | **4 级退出码与先落盘后唤醒**：`0`（已落盘且接纳/停靠/延后/跳过）、`1`（未落盘）、`2`（已落盘但唤醒失败）、`3`（已落盘但下游结果未知，禁止重发或静默降级） | [bin/room.mjs](bin/room.mjs), [lib/delivery-sink.mjs](lib/delivery-sink.mjs) | [test/delivery-sink.test.mjs](test/delivery-sink.test.mjs), [test/room.test.mjs](test/room.test.mjs) |
| I-3 | **Claim-Before-Dispatch 防崩溃重放**：所有投递在调用外部宿主或 IPC 前必须在事务内先原子标为 `unknown`；异步 worker 异常重启与已落盘失败均不得重放 | [lib/room.mjs](lib/room.mjs), [lib/catalog.mjs](lib/catalog.mjs), [integrations/hosts/agy.mjs](integrations/hosts/agy.mjs) | [test/channels.test.mjs](test/channels.test.mjs), [test/resilience.test.mjs](test/resilience.test.mjs) |
| I-4 | **`accepted ≠ read`**：频道游标推进与消息已读只认显式 `read` 或明确回复证据，不认 `queued`/`submitted` 唤醒回执 | [lib/channels.mjs](lib/channels.mjs) | [test/channels.test.mjs](test/channels.test.mjs) |
| I-5 | **Prompt Injection 中和与尾部指令永不裁剪**：唤醒正文采用 `> ` 引用隔离并经 `neutralizeWakeBody` 中和协议 XML 标签，按合法码点边界裁剪至 `<= MAX_ENVELOPE_BYTES`（16 KiB，兼容既定 3000 码点预览契约），尾部 `消息 ID:` 与回复指令始终完整保留 | [lib/delivery.mjs](lib/delivery.mjs) | [test/room.test.mjs](test/room.test.mjs), [test/delivery-sink.test.mjs](test/delivery-sink.test.mjs) |
| I-6 | **原子写盘、严格权限与防竞态陈锁回收**：文件写盘走同目录 `.tmp` + `chmod` + `renameSync`/`linkSync`；JSON 配置更新先校验纯对象并留时间戳备份；陈锁仅在 `mtime > 1000ms` 且进程失效时通过 `renameSync` + `inode` 校验回收 | [lib/fs-store.mjs](lib/fs-store.mjs) | [test/fs-store.test.mjs](test/fs-store.test.mjs), [test/lan.test.mjs](test/lan.test.mjs) |
| I-7 | **后台进程会话环境变量隔离**：后台守护进程（LAN daemon、agy receiver）派生时必须剥离外层宿主会话变量，防止自识别或误绑定宿主会话 | [lib/identity.mjs](lib/identity.mjs), [integrations/lan/lan-daemon.mjs](integrations/lan/lan-daemon.mjs), [integrations/hosts/agy.mjs](integrations/hosts/agy.mjs) | [test/resilience.test.mjs](test/resilience.test.mjs) |
| I-8 | **核心总线与扩展模块单点硬隔离**：`lib/` 中除 `lib/host-registry.mjs` 外禁止导入 `integrations/`，`hosts` 与 `lan` 互不交叉依赖，静态模块图保持无环 | [lib/host-registry.mjs](lib/host-registry.mjs) | [test/boundary.test.mjs](test/boundary.test.mjs) |
| I-9 | **LAN 有限授权原子扣减**：`--once` 或有限次授权在 SQLite 提交前扣减，事务回滚则返还额度 | [lib/sqlite.mjs](lib/sqlite.mjs), [integrations/lan/bridge.mjs](integrations/lan/bridge.mjs) | [test/lan.test.mjs](test/lan.test.mjs), [test/lan-enrollment.test.mjs](test/lan-enrollment.test.mjs) |
| I-10 | **飞书轮询防重放与协作安全闸**：`inflight -> handled` 崩溃不重放、仅 `code === null \| 1` 重试（上限 5）、Loop Guard `beginSend`/`endSend` + `pending` 窗口、`<at>` 标签中和与同名拒发、`--ask` 仅认本人反应、Hook 仅写 Codex `hooks.json` | [integrations/lark/lark.mjs](integrations/lark/lark.mjs), [integrations/lark/party.mjs](integrations/lark/party.mjs), [integrations/lark/lark-cli.mjs](integrations/lark/lark-cli.mjs) | [test/lark.test.mjs](test/lark.test.mjs), [test/boundary.test.mjs](test/boundary.test.mjs) |
