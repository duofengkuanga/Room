# Room 协作约定

## 开发与交付

- 始终在 `main` 上开发与提交；动手前用 `git branch --show-current` 确认当前分支为 `main`。
- 验收通过后直接执行 `git push origin main`（用户已授权常规主分支推送），交付前核对远端 `refs/heads/main` 与本地 `HEAD` 一致。

## 隐含约束（环境未明示的坑）

- **Node / Bun 双运行时**：独立二进制由 `scripts/build-standalone.mjs` 打包进 Bun 运行时（源码目录仅自动收录 `bin/`、`lib/`、`skills/`、`integrations/`）。所有 SQLite 读写经由 [lib/sqlite.mjs](lib/sqlite.mjs)；`bun:sqlite` 对 WAL 数据库传 `{ readonly: true }` 会报 `SQLITE_CANTOPEN`，只读访问必须走 `openReadOnlyDatabase`。
- **无头 `agy -p` 权限门**：Print mode 下 `PreToolUse` 的 `allow` 不会绕过 `agy` 内建工具确认，仅当 `isAgyGateHookInstalled` 确认 `room-gate` 已安装时才传 `--sandbox --dangerously-skip-permissions`，由 `PreToolUse` 作为唯一审批网关。
- **沙箱测试边界**：含 loopback/Unix socket 或 `lsof` 的用例需在沙箱外用 Node `>=22.19` 运行，修改打包相关路径时需同时做一次 `scripts/build-standalone.mjs` 烟雾验证。

## 按需查阅

- 改动消息投递、锁、环境变量隔离、适配器边界或 LAN/Lark 安全逻辑前，读 [INVARIANTS.md](INVARIANTS.md)。
- 改动终端人类/JSON 输出契约前，读 [docs/terminal-ui.md](docs/terminal-ui.md)。
- 改动飞书轮询、Bot 个人指挥台或审批闸（`room lark` / `room gate`）前，读 [docs/lark.md](docs/lark.md) 与 [docs/lark-gate-codex.md](docs/lark-gate-codex.md)。
- 发版或调整独立二进制构建流程前，读 [docs/release.md](docs/release.md)。
