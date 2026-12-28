# Codex 飞书待办审批与人工介入对接设计

本文档记录将 **Codex** 的权限审批与人工提问接入 Room 统一待办体系（`room_interventions` + `room lark hub` 全局单张聚合审批卡）的实现与演进。**阶段一（Codex Hooks 接入 + Ikaga 风格离机模式 `Away` + 探活兜底 + 起因上下文）已落地完成**，与 `agy` 共享同一套数据库表、卡片渲染器和回调路由。

## 设计原则

1. **审批范围完全由 Codex 自己决定**：通过原生 `PermissionRequest` 钩子接入，不在 Room 中维护自定义命令白名单，只拦截 Codex 明确发出“需要用户介入”信号的事件。
2. **人在电脑前不打扰，离机与远程任务全接管**：默认 `Away = off`（终端原生弹窗），`room gate away on` 或飞书 `/away on` 开启离机接管；飞书 Bot 1:1 远程派发的 Codex 会话自动标记为远程会话，无需开全局 `Away`。
3. **不可达与超时绝不卡死**：`room lark` 守护进程未运行时静默退出 `0` 无输出，超时同样静默退回 Codex 终端原生弹窗。
4. **待办永不过期**：写入 `room_interventions` 的待办项不设自动拒绝 TTL；未点击前持续保留在飞书聚合待办卡中（跨 14 天由 `hub.mjs` 自动续卡）。

## 已实现底座与阶段一（Codex Hooks）

- 存储、离机开关、模式切换、探活与双宿主钩子：[lib/gate.mjs](../lib/gate.mjs)（`room gate install codex` / `uninstall codex` / `hook codex` / `away on|off|status` / `mode questions|all`）
- 飞书 Bot 长连接、`/away` 远程开关与单张聚合待办卡：[integrations/lark/hub.mjs](../integrations/lark/hub.mjs)
- 统一单进程守护（HTTP 轮询 + WS 长连接）：[integrations/lark/lark-cli.mjs](../integrations/lark/lark-cli.mjs)

### 钩子挂载点（`$CODEX_HOME/hooks.json` 或 `.codex/hooks.json`）

- **`PermissionRequest`**（`matcher: ".*"`）：拦截 Codex 需人工审批的命令执行、`apply_patch` 文件修改与 MCP 工具；默认 `mode = questions` 时自动放行（仅提问与拍板走飞书待办卡），执行 `room gate mode all`（或设置 `ROOM_GATE_MODE=all`）后将权限审批写入飞书待办卡并输出标准 `hookSpecificOutput.decision`（`allow` / `deny` + 替代说明），超时或不可达时静默退回终端。
- **`PreToolUse`**（`matcher: "request_user_input|ask_user_question"`）：将原生提问与选项渲染为飞书卡片按钮，支持点选或引用回复自定义文本。
- **`Stop`**：本轮回答结束时校验当前回合是否对应未回复的飞书 Bot 需求（通过 transcript/rollout 精确核对消息 ID，绝不串台），若模型因沙盒受限未运行 `room reply`，由宿主在沙盒外代为回写 Room 以便秒级转发回飞书。
- `room gate install codex` 复用 `safeUpdateJsonFile(..., { backup: true })` 写入，完整保留已有 `PostToolUse`（如 `room lark hook`）与用户自定义钩子，严禁写入任何 Claude Code 目录。

### 与 agy 对齐的飞书自动回传与离线续写

- **在线自动回传双兜底**：飞书派发给 `codex:<uuid>` 后，优先转发显式 `room reply`；若 Codex 默认 `workspace-write` 沙盒拦截 `~/.room/room.sqlite` 写入，除 `Stop` 钩子秒级代写外，`room lark` 守护进程还会读取 `$CODEX_HOME/sessions/**/rollout-*-<uuid>.jsonl`，待本轮 `task_complete` / 最终答复完成后自动去重转发回飞书。
- **离线自动续写**：当目标 `codex:<uuid>` 离线或无法实时唤醒时，守护进程自动通过按会话串行的后台队列执行 `codex exec resume --json -o <tmp> <thread_id> <prompt>`（自动恢复该线程原本的项目 `cwd`），把最终答复直接发回飞书。
- **沙盒白名单建议**：为避免 Codex 调用 `room reply` 频繁触发沙盒提权，建议在 `~/.codex/config.toml` 中添加（`room doctor` 与 `room gate install codex` 会自动检测提醒）：

```toml
[sandbox_workspace_write]
writable_roots = ["/Users/<用户名>/.room"]
```

## 阶段二：Codex App Server 原生双向审批（后续可选演进）

相较于同步子进程 Hook，**Codex App Server**（JSON-RPC / WebSocket，见 [lib/codex-turn.mjs](../lib/codex-turn.mjs)）可提供不依赖子进程超时的原生异步审批协议：

| Codex App Server 事件 | 映射到 `room_interventions` | 飞书卡片操作 | 回写 App Server |
| --- | --- | --- | --- |
| `item/commandExecution/requestApproval` | `kind: 'approval'`, `toolName: 'commandExecution'`, `detail: command` | `[允许]` / `[拒绝]` | 返回对应 `request_id` 的 `accept` / `decline` |
| `item/fileChange/requestApproval` | `kind: 'approval'`, `toolName: 'fileChange'`, `detail: diff 摘要` | `[允许]` / `[拒绝]` | 返回 `accept` / `decline` |
| `request_user_input` / 提问事件 | `kind: 'question'`, `options: [...]`, `allowCustom: true` | 选项按钮 + 引用卡片自定义回复 | 回传用户选中的选项或自由文本 |

## 验收清单

- [x] `room gate install codex` / `uninstall codex` 保留既有 `hooks.json` 内容并生成时间戳备份。
- [x] `Away = off` 或守护进程离线时自动退回终端，绝不阻塞。
- [x] Codex `PermissionRequest`（命令 / `apply_patch`）与 `PreToolUse` 提问正确写入待办卡、支持允许/拒绝附说明与超时退回终端。
- [x] 与 `agy` 同时产生待办时，两者的待办正确汇集在同一张待办审批卡中，标明 `codex` / `agy`、工程名与起因上下文。
