# 额外宿主

这些宿主共用 Room 的请求 ID、会话地址和回信路由。按下面的方式启用接收端后，用 `room who` 查看地址。

## OpenCode 2.2.1+

在 `room agents` 中选中 OpenCode，会安装 OpenCode 插件和同名技能。重新加载 OpenCode 后，可在当前会话输入 `/room`，也可以直接输入 `/room 请让 reviewer 审查当前 diff`。命令在当前会话选用 Room 技能，保留随请求附加的文件。[OpenCode 命令注册接口](https://dev.opencode.ai/docs/build/plugins/server#commands)

手工配置时，将仓库中的 [Room 技能](../../skills/room/SKILL.md) 放在 OpenCode 用户配置目录的 `skills/room/SKILL.md`，再把下面的导出放进 `plugins/room.js`。将示例 URL 换成 Room 安装位置。

```js
export { default } from 'file:///absolute/path/to/Room/integrations/hosts/opencode.mjs';
```

模型在该会话中调用 shell 时会继承精确的 `ROOM_SESSION=opencode:ses_…`。从另一个会话向这个地址发信，插件会向同一个 OpenCode 会话提交 `delivery: 'queue'` 的原生请求。只有与会话 ID 匹配的入队回执才确认已入队。归档、删除、迁移与插件卸载会结束该会话的接收。SDK 夹具覆盖了两个会话同时调用工具、忙时入队、异常回执和归档。[OpenCode V2 服务端插件](https://dev.opencode.ai/v2/docs/build/plugins/server)

## Hermes

按 Hermes 的插件安装方式启用本目录中的 `hermes` 插件。将 Room 可执行文件放在 Hermes 网关的 PATH 上，或为该用户环境设置 `ROOM_BIN` 的绝对路径。Hermes 默认对插件关闭主动投递。若需要主动唤醒，在 Hermes 自己的配置中给 `plugins.entries.room.allow_gateway_injection` 授权。

在要接入的本地 CLI、TUI 或 Desktop 聊天执行 `/room join`。Hermes 提供当前聊天的标识和路由键；后台接收端只向登记的精确路由调用 `ctx.inject_message`。同行消息带着来源，宿主负责检查权限并调度当前会话。`/room leave`、会话删除或重置会注销登记。宿主拒绝或未确认时，Room 保留消息，停止自动重投。插件与 CLI 之间使用本机子进程管道。SDK 夹具验证了两个路由不同的会话、宿主拒绝、退出和进程收尾。[Hermes 消息投递接口](https://github.com/NousResearch/hermes-agent/blob/93dd2a4efb0709ceac09969b85d306e768b53815/website/docs/user-guide/features/plugins.md#injecting-messages)

## Grok Build

打开 Grok Build 会话后，`room who` 会通过本机 Grok 服务发现同一用户的常驻会话及其工作目录。使用 `room dm grok:<完整会话UUID> '请审查最近一次改动'` 发给指定会话，或用 `grok.<项目名>` 选择唯一候选。Grok 会话中的 shell 可用 `room reply <消息ID> <结果>` 原路回信。[协议与回执测试](../../test/grok-host.test.mjs)

## Antigravity CLI

选择 `agy` 后会在 `~/.gemini/config/skills/room/` 安装 Room 技能，Antigravity App 和 CLI 共享这个目录。在已有的 CLI 窗口运行 `/skills reload` 后即可使用 `/room`。[Antigravity 技能目录](https://antigravity.google/docs/skills/)

先在自己的环境中安装并登录 `agy`。下面的操作在当前 Room 数据目录中管理一个明确启用的接收端。`ROOM_AGY_BIN` 可指定 `agy` 可执行文件的绝对路径。

```sh
room agy start --cwd /path/to/workspace
room agy status
room dm agy:receiver '解释这次改动。'
room agy stop
```

`serve` 用于前台运行。`start`、`serve` 支持 `--model` 和以秒为单位的 `--timeout`。接收端按顺序处理已接纳任务，使用公开的 `-p`、`--output-format json`、`--conversation` 接口。同一工作区和消息频道沿用返回的 conversation ID。终态回答由 Room 回复到原请求，过长结果会在接收机私有的 `ROOM_HOME/agy-results` 保留全文。工作进程意外退出后，已接纳但在途的操作会产生结果未知的回信。启动接收端不会自动执行之前离线时未接纳的消息。

交互窗口在工具环境中携带 `ANTIGRAVITY_CONVERSATION_ID`、`ANTIGRAVITY_LS_ADDRESS` 和 `ANTIGRAVITY_CSRF_TOKEN`。在该窗口内执行任意 Room 命令（如 `room join` / `room rename` / `room whoami`）或触发 `room gate hook agy` 时，Room 会将其本机回环端点与进程身份（PID、启动时间）安全写入私有 `ROOM_HOME/agy-endpoints.json`（权限 `0600`），同时结合 `presence/*.lock` 与 `agy acp` 脑目录发现本机活跃窗口。此后向该 `antigravity:<UUID>` 发私信都会先二次核验进程与端口存活、中和大写伪标签，再通过 `agy agentapi send-message` 实时送入正在运行的交互窗口；窗口关闭后自动清理失效端点，飞书 Hub 默认在 iTerm2 不抢焦点新标签里通过 `agy -r <UUID> -i ...` 原生恢复（也可通过 `room spawn` 主动拉起、用 `room peek` 只读查看进展）。无界面接收端 `agy:receiver` 仍可用于无交互窗口时的常驻接单。审批与人工介入通过 `room gate install agy` 接入（见 [飞书集成与审批闸](../../docs/lark.md)）。[CLI 无界面模式](https://antigravity.google/docs/cli/headless/)

## cmux

在需要标记的 cmux 表面中，从已接入的真实 agent 执行 `room cmux join`。`room cmux list` 展示已绑定的表面，`room dm surface:<UUID> '…'` 通过该表面登记的稳定 Room 会话地址投递。cmux 的 `identify` 命令能同时证实表面 UUID 和短引用时，也可使用 `surface:7` 这样的地址。每次数值寻址都会重新核对当前 UUID。`room cmux leave` 清除当前会话自己的绑定。切换到其他 agent 后需要重新登记。[cmux 的地址和查询](https://github.com/manaflow-ai/cmux/blob/1d49249b46f4fb1c8292cc7147750f1e2f5d0c25/skills/cmux/references/handles-and-identify.md)
