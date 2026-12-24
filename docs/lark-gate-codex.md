# Codex 飞书待办审批与人工介入对接设计

本文档记录将 **Codex** 的权限审批与人工提问接入 Room 统一待办体系（`room_interventions` + `room lark hub` 全局单张聚合审批卡）的后续实现方案。`room gate` 持久化状态机与 `room lark` Bot 指挥台已完成落地，Codex 对接直接复用同一套数据库表、卡片渲染器和回调路由，无需改造飞书侧。

## 设计原则

1. **审批范围完全由 Codex 自己决定**：不在 Room 中维护自定义命令白名单，只拦截 Codex 明确发出“需要用户介入”信号的事件。
2. **待办永不过期**：写入 `room_interventions` 的待办项不设自动拒绝 TTL；未点击前持续保留在飞书聚合待办卡中（跨 14 天由 `hub.mjs` 自动续卡）。
3. **两阶段落地**：先用 `hooks.json` 快速打通，再升级为 `codex app-server` 原生双向审批协议作为长期主力方案。

## 复用底座（已实现）

- 存储与等待原语：[lib/gate.mjs](file:///Users/xujiequan/bingo/Room/lib/gate.mjs)（`createIntervention`、`waitIntervention`、`resolveIntervention`）
- 飞书 Bot 长连接与单张聚合待办卡：[integrations/lark/hub.mjs](file:///Users/xujiequan/bingo/Room/integrations/lark/hub.mjs)
- 统一单进程守护（HTTP 轮询 + WS 长连接）：[integrations/lark/lark-cli.mjs](file:///Users/xujiequan/bingo/Room/integrations/lark/lark-cli.mjs)

## 阶段一：Codex Hooks 快速接入（`room gate install codex`）

### 1. 钩子挂载点（`~/.codex/hooks.json` 或 `.codex/hooks.json`）

- **`PermissionRequest`**（主力权限审批入口）：
  - 触发时机：仅在 Codex 自身沙箱/审批策略判定需要人工放行时触发（命令提权、越界写、网络访问等）。
  - 动作：执行 `room gate hook codex-permission`，从 stdin 读取工具名、命令/补丁摘要与 thread ID，写入 `kind: 'approval', host: 'codex'` 待办，并调用 `waitIntervention` 阻塞等待飞书点击。
  - 返回：按 Codex `PermissionRequest` 约定输出 `allow` / `deny` 决策 JSON。
- **`request_user_input` / 提问约定**：
  - 当 Codex 需要向用户澄清需求或做多选决策时，在 Skill 中引导调用 `room gate request --kind question --title ... --options ... --wait`（或通过 `PreToolUse` 拦截原生提问工具），把选项渲染为飞书卡片按钮并等待答复。

### 2. 配置安装与安全

- `room gate install codex` 复用 `safeUpdateJsonFile(..., { backup: true })` 写入 `$CODEX_HOME/hooks.json`，保留已有 `PostToolUse`（如 `room lark hook`）与用户自定义钩子；首次启用需在 Codex `/hooks` 中确认信任。
- 不写入任何 Claude Code 配置目录。

## 阶段二：Codex App Server 原生双向审批（长期主力方案）

相较于同步子进程 Hook，**Codex App Server**（JSON-RPC / WebSocket，见 [lib/codex-turn.mjs](file:///Users/xujiequan/bingo/Room/lib/codex-turn.mjs)）提供真正异步、无超时的原生审批协议，适合作为下班后远程跑长任务的最终形态：

| Codex App Server 事件 | 映射到 `room_interventions` | 飞书卡片操作 | 回写 App Server |
| --- | --- | --- | --- |
| `item/commandExecution/requestApproval` | `kind: 'approval'`, `toolName: 'commandExecution'`, `detail: command` | `[允许]` / `[拒绝]` | 返回对应 `request_id` 的 `accept` / `decline`（后续可扩展 `acceptForSession`） |
| `item/fileChange/requestApproval` | `kind: 'approval'`, `toolName: 'fileChange'`, `detail: diff 摘要` | `[允许]` / `[拒绝]` | 返回 `accept` / `decline` |
| `request_user_input` / 提问事件 | `kind: 'question'`, `options: [...]`, `allowCustom: true` | 选项按钮 + 引用卡片自定义回复 | 回传用户选中的选项或自由文本 |

### 关键收益

1. **真正无限期挂起**：不依赖任何 Hook 子进程超时，下班后隔一整夜点允许也能原回合继续执行。
2. **零白名单维护**：完全遵从 Codex 原生沙箱与审批策略。
3. **断线兜底一致**：即使本机重启导致原 App Server 会话断开，`room_interventions` 仍持久化在 SQLite；用户点击后，`hub.mjs` 检测到 `waiterAlive === false`，自动通过 `room dm codex:<thread_id>` 把决策结果送回原会话恢复上下文。

## 验收清单（实现 Codex 阶段时逐项核验）

- [ ] `room gate install codex` / `uninstall codex` 保留既有 `hooks.json` 内容并生成时间戳备份。
- [ ] Codex 触发普通只读命令时不弹出飞书审批；触发需审批命令时在 1 秒内出现在 `quanwei` 聚合待办卡中。
- [ ] 在飞书点「允许」/「拒绝」后，Codex 在 1 秒内继续执行或收到拒绝原因，卡片原地更新。
- [ ] 与 `agy` 同时产生待办时，两者的待办正确汇集在同一张待办审批卡中，标明 `codex` / `agy` 与各自工程名。
