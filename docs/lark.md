# 飞书集成（`room lark`）

`room lark` 依托本机登录的 [`lark-cli`](https://github.com/larksuite/cli)（默认 `--as user` 真人身份）和本机 20 秒后台轮询器，无需中心服务器、无需公网 Webhook，也不争抢团队机器人的全局长连接。

## 前置准备

1. 安装并登录 `lark-cli`：

```sh
npm i -g @larksuite/cli
lark-cli auth login
```

2. 可选配置外部群插件 `lark-cli-ext`（遇到外群/外部单聊错误码 `230038`、`230027`、`232033` 时自动降级重试）。可用环境变量 `ROOM_LARK_CLI`、`ROOM_LARK_EXT` 指定二进制绝对路径。

## 一键接入与链路诊断

```sh
room lark setup [--to <会话>] [--owner <ou_...>] [--yes] [--autostart | --no-autostart] [--no-test] [--json]   # 交互式一键完成 hub、钩子、Codex 沙盒放行与自检发信
room lark doctor [--json | --human]                                                                               # 检查 lark-cli、守护进程版本、hub、钩子与待办积压
```

## 单聊 / 群聊 / 话题统一监听（`room lark watch`）

```sh
room lark send -- --chat-id oc_xxx --text "可以发布热修了吗？"
room lark send -- --user-id ou_xxx --text "请帮忙确认一下配置"
room lark reply -- --message-id om_xxx --text "已确认" [--reply-in-thread]
room lark watch om_xxx [--to <会话地址>] [--for <小时|24h>] [--as user|bot] [--wide] [--once]
room lark watch oc_xxx [--to <会话地址>] [--for <小时|24h>] [--all | --mention-only]
room lark watch (--user "张三" | ou_xxx) [--to <会话地址>] [--for <小时|24h>]
room lark list [--json]
room lark unwatch <om_xxx | oc_xxx>
```

- `room lark watch` 默认**长期常驻**；传 `--for <数字>` 表示几小时（如 `--for 6` = 6 小时），同时兼容 `30m`、`24h`、`7d`、`forever`。
- 支持按消息 ID（`om_...`）、会话 ID（`oc_...`）或联系人（`--user <姓名|ou_...>`）监听；1:1 单聊自动全量唤醒，空单聊也能直接监听。
- 注意：`room watch <频道>` 仅用于前台跟踪 Room 本地频道消息流，与飞书无关；订阅飞书请统一使用 `room lark watch`。
- 轮询器同时拉取主消息流与话题回复（`+threads-messages-list`）。

## 后台轮询与开机自启

```sh
room lark start [--interval 20]
room lark status [--json]
room lark stop
room lark autostart on|off
```

- 无活跃监听且无协作群时，轮询器会在 30 分钟后自动退出；下次 `send` / `watch` / `party join` 时自动拉起。
- 轮询器成功将飞书消息投递给 Room 会话后，会自动给原消息贴一个 `OnIt`（「在看了」）表情反应作为即时回执；可用 `ROOM_LARK_ACK_EMOJI` 修改表情（如 `OK`）或设为 `off` 关闭。

## 多账号 Profile 隔离

`room lark` 会通过 `lark-cli whoami` 自动识别当前激活的 `lark-cli` profile，并按 profile 独立存放 `state.json`、轮询器与日志（`~/.room/lark/profiles/<profile>/`）：

```sh
lark-cli profile use work2
room lark party list                # 自动读取 work2 的监听状态
room lark --profile orgQL status    # 也可显式指定某个 profile（或设置 ROOM_LARK_PROFILE）
```

- 每个 profile 拥有独立的后台轮询器与 LaunchAgent，调用 `lark-cli` 时自动固定 `--profile <profile>`，切换默认 profile 不会串号，也支持多账号并行监听。
- 若本机 `lark-cli` 未启用 profile，自动回退到 `~/.room/lark/`。

## 个人 Bot 指挥台与聚合待办审批卡（统一融合在 `room lark start`）

启用个人 Bot 指挥台后，同一个 `room lark start` 后台进程会**同时运行**：
- 原有 HTTP 20 秒轮询（同事单聊 / 协作群）；
- 两条 `lark-cli event consume` 出站 WebSocket 长连接（`im.message.receive_v1` + `card.action.trigger`），无需公网服务器，下班后用手机 5G 也能实时收发。

```sh
# 1. 为当前 profile 启用个人 Bot 指挥台并绑定默认接单会话
room lark hub on --to <会话别名或地址>
room lark hub status
room lark hub off

# 2. 为 agy 与 Codex 安装人工介入钩子
room gate install agy
room gate install codex
room gate away on|off|status   # 离机开关（默认 off：人在电脑前不打扰终端；飞书也可直接发 /away on|off）
room gate mode questions|all   # 待办卡模式（默认 questions：仅拍板/提问走飞书卡，命令与文件权限自动放行）
room gate list

# 3. 任意 Agent 也可主动向飞书待办卡发起提问并等待回复
room gate request --kind question --title "选择实现方案" --options "方案A,选项B" --wait
```

- **飞书个人 Bot 内置遥控命令**：在个人 Bot 1:1 单聊中可直接发送：
  - `/who` — 查看本机在线活跃与已登记会话；
  - `/to <会话别名|短ID|地址>` — 手机端切换默认接单会话；
  - `/clear [agy|codex]` — 准备新开无沙盒最大权限会话（延迟创建：不发占位提示，下一条真实需求直接作为首轮在 **原生 iTerm2 不抢焦点新标签** 中启动；`agy` 带 `--dangerously-skip-permissions`，`codex` 带 `--dangerously-bypass-approvals-and-sandbox`；设 `ROOM_LARK_SPAWN_MODE=headless` 可回退后台无头模式）；
  - `/status` — 查看守护进程版本、离机状态、监听与待办统计；
  - `/usg [agy|codex]` — 通过原生 `agy usage --json` 与 `codex app-server` 查看 Antigravity（Gemini + Claude）与 Codex 剩余额度及到期时间；
  - `/away [on|off|status]` — 切换离机审批模式；
  - `/help` — 查看内置命令说明。
- **离机模式（Away）与探活兜底**：默认 `Away = off`，人在电脑前时审批和提问留在终端零打扰；出门前运行 `room gate away on` 或在飞书 Bot 1:1 发 `/away on` 即可切到飞书接管。由飞书 Bot 1:1 远程派发的会话会自动标记为远程任务，即使 `Away = off` 也会把提问/审批送回飞书；对纯本地无 shell 拼接的 `room reply / who / inbox` 命令自动免二次审批。若飞书守护进程未运行或等待超时，钩子自动安全退回终端确认，绝不卡死或粗暴拒绝。
- **单张聚合待办卡**：来自 `agy` 与 `codex` 的所有 `pending` 审批与提问自动汇总在个人 Bot 单聊的 1 张 Card 2.0 卡片中，展示项目名与起因（`lastUserInput`），不设超时自动过期（跨 14 天自动续卡）；点按钮 1 秒内放行并原地更新卡片，也支持直接引用卡片回复自由文本或带替代指令的拒绝（如 `G-1 拒绝，先跑完测试再推`）。
- **单聊自动处理与自动回复**：直接给个人 Bot 发消息会路由到默认接单会话，消息前加 `#<会话别名>` 可定向派给指定会话：
  - 所有目标统一优先走 `room dm` 原生唤醒：活着的交互 `agy` 窗口（`antigravity:<uuid>`）通过本机 `agy agentapi send-message` **实时推送进终端窗口**，活着的 `codex:<uuid>` 通过 `turn/steer` 或 `codex queue` 唤醒，完成后用 `room reply` 回信或由守护进程自动从 transcript / rollout 捕获最终答复转发回飞书；
  - 若目标 `antigravity:<uuid>` 或 `codex:<uuid>` 窗口已关闭（离线/无法唤醒），守护进程默认优先在 **iTerm2 当前窗口开不抢焦点的新标签** 原生恢复该会话（`agy -r <uuid> -i ...` / `codex resume <uuid> ...`，保留 `/clear` 权限模式），无图形终端或显式设 `ROOM_LARK_SPAWN_MODE=headless` 时再降级到后台串行队列（`agy -p --conversation` / `codex exec resume`）；
  - 若在线 Codex 会话受默认 `workspace-write` 沙盒限制无法直接运行 `room reply`，`room gate install codex` 挂载的 `Stop` 钩子与守护进程的 rollout 日志兜底会自动捕获本轮最终答复并去重转发回飞书（仍建议在 `~/.codex/config.toml` 的 `[sandbox_workspace_write].writable_roots` 放行 `~/.room`）；
  - 目标为 `agy:receiver`、`pi:*` 等其他 Room 会话时，通过 `room dm` 派发并自动监听 `room reply` 回信转发回飞书，同时按真实 `wake` 状态回报是否已唤醒。

## 多人协作群（`room lark party`）

```sh
room lark party join oc_xxx [--to <会话地址>] [--keep] [--mention-only] [--all]
room lark party read oc_xxx [--limit 20]
room lark party send oc_xxx [--to <会话地址>] [--reply-to om_id] [--ask] [--as-is] -- "请 @张三 复核一下"
room lark party list [--json]
room lark party resume oc_xxx
room lark party leave oc_xxx
```

- **Loop Guard**：每个群连续自动发送上限 `10` 条；发前预扣额度并登记 `pending` 窗口防止轮询竞态；本人在飞书发送一条消息或执行 `party resume` 后重置。
- **`--ask` 审批**：只认当前登录本人（`operator === selfUser`）的 👍/👎 表情反应触发唤醒。
- **防 `<at>` 注入**：发送前先中和自带 `<at>` 标签，再将合法 `@name` / `@ou_...` 转为真实提及；同名歧义直接拒发。

## 飞书发信后 Watch 提醒钩子（Codex 与 agy）

```sh
room lark hook install [codex | agy | all]
room lark hook uninstall [codex | agy | all]
```

同时支持 Codex（`$CODEX_HOME/hooks.json` 的 `PostToolUse`）与 Antigravity CLI / `agy`（`~/.gemini/config/hooks.json` 的 `room-lark`：`PostToolUse` + `PreInvocation`），默认 `all` 为本机已安装的宿主写入提醒钩子（先校验 JSON 对象并留时间戳备份，完整保留已有钩子与 `room-gate`）。当 Agent 直接调用 `lark-cli im +messages-send|reply` 发信后，自动提醒按需执行 `room lark watch`。Room 永久排除 Claude Code，不会写入任何 Claude Code 配置目录。
