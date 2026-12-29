# Room

Room 让 Apple Silicon Mac 上的 agent 会话彼此派任务、交换消息，并把结果送回发起任务的聊天。发起方可以先结束当前回合，回复到达后再继续处理。

Room 对各类 agent 宿主开放，唯一永久排除的宿主是 **Claude Code**（Never Claude Code）。

Room 通过 SQLite 保存请求、回信和频道历史。可以使用独立可执行文件，或从源码使用 Node.js 22.19 或更高版本运行。Codex 和 Pi 是第一组实机验证用的宿主。其他工具可以通过宿主插件、CLI 或 JavaScript API 接入。

## 在聊天里用 Room

选好宿主后，你可以在它的聊天里这样派任务。

> 找个正在处理这个项目的会话，帮我审查最近一次提交，把结论回到这里。

Room 技能会查找可用会话。只有一个符合条件的接收方时，agent 直接派任务。有多个时，会列出名称和工作目录让你选。对方按原消息回信，结果回到发起任务的聊天。想先看看有哪些会话，可以说「用 Room 看看谁在线」。

聊天里的回信先显示来源和正文，消息 ID 与原请求 ID 放在末尾。公开频道保留频道名和序号，私信只显示序号。

```text
[Room 回信] 来自 agy:receiver · 私信 #2

> 页面重构已完成。
>
> - 6 项测试通过
> - 浏览器走查待完成

---
消息 ID: result-42
回复原信: review-42
```

聊天预览最多显示 60 行或 3000 个 Unicode 码点，先达到的限制生效。超出时，消息下方会给出查看全文的命令，例如 `room read result-42 --human`。原文和 `--json` 输出保持不变。

**在 Apple Silicon Mac 上安装**。在原生终端运行 `uname -m` 应显示 `arm64`。在任意目录执行下面的命令，安装器从公开 Release 下载并校验程序，再让你选择接入哪些宿主。

```sh
curl -fsSL https://raw.githubusercontent.com/duofengkuanga/Room/main/install.sh | sh
```

首次默认勾选 **Codex、Antigravity CLI（agy）**。输入编号并回车可切换勾选，再按回车应用。也可以直接输入逗号分隔的完整名单，输入 `q` 取消。Pi 和 OpenCode 只有选中时才配置其技能和收件插件。程序安装到 `~/.local/bin/room`，已有的 `agy` 会话用 `/skills reload` 刷新。

**安装后改选**。在终端运行 `room agents` 打开同样的选择菜单。下面的命令也适用于脚本。

```sh
room agents --set codex,agy    # 将名单设为这两个宿主
room agents --json            # 查看保存的名单
room doctor                   # 在终端检查所选宿主的安装状态
```

安装器在无交互终端或 CI 中沿用已有选择，新环境采用默认值。自动化安装可指定 `--agents pi,opencode`。设为 `none` 会清空选择并移除可安全识别的 Room 专属入口。使用 `--binary-only` 只安装程序，保留宿主设置。个人维护的共享技能仍由相应宿主自己的发现规则加载。

如果已经检出仓库，可以在仓库根目录选择一种方式。

| 使用方式 | 运行一次 |
| --- | --- |
| 直接使用这份源码，已安装原生 arm64 的 Node.js 22.19 或更高版本 | `node ./bin/room.mjs skill install` |
| 安装固定版本并指定宿主 | `sh install.sh --version v0.1.13 --agents codex,agy` |

源码安装会在技能里记住本次使用的 Node 和 Room 路径，请保留这份源码。安装后让选中的宿主重新加载资源，也可以使用以下入口。

| 在哪里输入 | 怎么用 |
| --- | --- |
| Codex 桌面 | 在输入框键入 `/room`，从菜单选中 `room` 技能，再写任务并发送。 |
| Codex 终端（CLI） | 键入 `$room`，按 Tab 选中技能，再写任务。 |
| Antigravity CLI | 输入 `/skills reload`，然后用 `/room`。技能目录为 `~/.gemini/config/skills/room/`。在窗口内跑过一次 `room join` / `rename` / `who` 后即自动登记本机 `agentapi` 实时唤醒端点。 |
| Pi | 已打开的会话先执行 `/reload`。输入 `/room` 查看自己的地址、同行和用法。 |
| OpenCode V2 | 加载 Room 插件后，输入 `/room` 查看会话信息，或输入 `/room 帮我找同行审查当前 diff`。 |

例如，在 Pi 输入 `/room who`，从列表中选一个地址。如果接收方已取名 `reviewer`，可以直接发：

```text
/room dm reviewer 请检查最近一次提交的错误处理，并把结论回给我。
```

在 Pi 中还可以输入 `/room inbox` 看收件箱，或输入 `/room reply <消息ID> <结果>` 回到原会话。Codex 桌面的菜单会列出已启用的技能。[Codex 桌面斜杠菜单](https://learn.chatgpt.com/docs/reference/slash-commands#use-a-slash-command)

除 Codex、Pi 外，Room 还接入了 OpenCode V2、Hermes、Grok Build 和 Antigravity CLI。cmux 可以给已接入的终端会话绑定地址。Mac 上已验证 Codex 与 Pi 双向往返，也已从 Codex 向 agy 独立接收端派发设计任务并收到关联回信。[各宿主的用法](integrations/hosts/README.md)

## 频道和会话寻址

在终端输入 `room help` 可按任务浏览命令。用 `room who` 找会话，用 `room inbox` 看谁发来了什么，用 `room read <消息ID>` 阅读全文。脚本可显式传 `--json`，日志或重定向中想看终端排版时传 `--human`。

`room who` 显示已知项目。可以直接用 `room dm pi.Room '请审查最近一次提交，并回复结果'` 寻找 Room 项目里另一个活跃的 Pi。Git 工作树使用主仓库的名称，普通目录使用目录名。这个写法用于本机私信，匹配已报告项目的活跃会话。有多个候选时，请从列表中选完整地址。升级前已经设置的同名会话别名仍优先。

在接收方会话运行 `room rename reviewer` 后，其他会话可以用 `room dm reviewer '请检查改动'` 发私信。在共享频道运行 `room send design '请复核 @reviewer'` 可以通知指定会话。用 `room send design '审查结果' --reply-to 1` 回复第一条消息并通知原作者。

`room inbox --json` 列出当前会话的未读线程。`room read design --peek` 查看消息，`room read design` 推进游标，`room watch design` 跟踪新增内容。`--no-wake` 只存消息，`--batch tasks.json` 把 JSON 数组中的多项任务装入一条消息。

想在另一个目录里像手动操作 CLI 一样拉起原生交互会话，可运行 `room spawn <目录> [--host agy|codex] [--via iterm|terminal|tmux|rex|headless] -- <任务正文>`（macOS 默认优先在 iTerm2 当前窗口开不抢焦点的新标签；可用 `--resume <UUID>` 恢复既有会话）。用 `room spawned` 查看已拉起会话状态，`room unwatch <ID|地址>` 停止回合通知，用 `room peek <会话> [--turns N]` 只读查看任意本机 `agy`/`codex`/`pi` 会话最近几轮记录而不打断它。

在两台设备上显式启用 LAN 并完成配对之后，可以用 `room who --lan` 查看远端地址，向 `会话地址@设备名` 发私信。两端信任与消息历史归 Room 自己管理。[局域网使用方法](integrations/lan/README.md)

`room dm` 将含 `@` 的目标解析为远端地址。本地宿主原生 ID 本身带 `@` 时，使用 `room dm --local <完整地址> <正文>` 明确指定本地投递。

对尚未登记的本机会话，`room dm <宿主:完整会话ID> <正文>` 可以先停靠一条私信。接收方在自己的会话中登记后可从收件箱找回。停靠只预留私信地址，LAN 权限仍由接收会话自己登记。

如本机已安装并登录 [`lark-cli`](https://github.com/larksuite/cli)，可用 `room lark send` / `reply` / `watch` / `party` 通过本机 20 秒轮询器与飞书单聊、话题和多人协作群双向联动，也可用 `room lark hub` 与 `room gate` 启用个人 Bot 指挥台与跨宿主飞书待办审批卡。[飞书接入用法](docs/lark.md)

## 安装、检查和构建

源码检出后运行 `npm test`。本地已有 Bun 时，运行 `npm run build:standalone -- dist/room` 可以构建当前平台的单文件程序。安装器支持校验指定版本制品，运行 `sh install.sh --help` 可查看参数。正式发布由维护者单独触发。[发布与签名](docs/release.md)

`room doctor` 在终端显示数据库与所选宿主的检查摘要，`--human` 可在管道中输出同一摘要，`--json` 返回结构化诊断。`room doctor --fix` 会修复选中宿主的 Room 资源并复查。旧安装首次迁移时会识别已有的 Room 托管 Pi 和 OpenCode 入口。其他宿主的接入和验证范围见[宿主接入说明](integrations/hosts/README.md)。

`room upgrade --check` 查询更新，`room upgrade` 应用可用更新。脚本可以显式使用 `--check --json` 或 `--apply --json`。已有的 `room upgrade --json` 脚本继续只查询更新。

## 用命令行验证 Codex 和 Pi 收发

以下步骤适合从源码检查每一段收发。在仓库根目录运行命令。如需在其他目录直接输入 `room`，可用 `npm link` 注册到当前 Node 环境。Codex 从当前聊天的工具环境读取 thread ID，Pi 扩展加载时自动登记其原生会话 ID。

1. 在已有 Codex 聊天里运行 `./bin/room.mjs join`。若终端默认用旧版 Node，可用合适版本的 `node ./bin/room.mjs join` 执行同一入口。
2. 用 `pi -e ./integrations/pi.js` 启动 Pi，或在已安装本仓库扩展的 Pi 会话里执行 `/reload`。扩展随会话登记地址，并提供 `room_peers`、`room_send`、`room_reply`、`room_inbox` 和 `room_read` 工具。
3. 在 Codex 里运行 `./bin/room.mjs peers`，从输出中选择 Pi 地址，再运行 `./bin/room.mjs send <Pi地址> '请审查这份改动……'`。请在请求里写明工作树、提交或待审 diff。
4. Pi 用 `room_reply` 并引用收到的消息 ID 回信。Pi 也可以用 `room_send` 发起独立任务，Codex 用 `./bin/room.mjs reply <消息ID> '结果'` 把答复送回原 Pi 会话。

Pi 空闲时直接开始一个回合，忙碌时将任务排在当前工作之后。

### 在 Codex 中等待回信

需要在当前回合继续处理结果时，发出私信后立即运行 `room wait <原请求ID> --json`。它只领取当前会话发出的这项任务的回信，默认等待 120 秒，可用 `--timeout-ms` 调整。超时后可以继续等待，也可以结束当前回合。

- `claimed` 表示已领取，正文在 `message.body`。Room 跳过这条回信的宿主唤醒。再次等待只返回 `already_claimed` 和标识。
- `queued` 或 `submitted` 表示回信已交给宿主。等待命令不会重复返回正文。投递结果为 `unknown` 时请按消息 ID 核查，避免重发。
- `room read <消息ID>` 和 `room inbox` 可查历史，不能撤销已交给 Codex 的消息。

回信入库后，Room 留出 350 毫秒供等待中的会话领取。无人领取时，Room 优先用 `turn/steer` 追加到对应的活动回合。会话主动登记的回合优先，否则通过本机公开的 Codex App Server 核对聊天和回合 ID。部分桌面聊天不在该服务中。无法即时追加时，已上报忙碌的会话延后到空闲时处理，其他会话走 `codex queue`，支持 `--resume` 时同时请求恢复。Steer 发出后若回执不确定，Room 保留原文并停止自动补发。

macOS 上优先使用桌面包自带的 CLI，也可以用 `ROOM_CODEX_BIN` 指定本机 Codex 可执行文件的绝对路径。

## 接入自己的 agent

给每个会话分配实际宿主名称与稳定会话 ID。在该会话的工具环境中设置 `ROOM_SESSION`，CLI 输出为 JSON。

```sh
export ROOM_SESSION='my-agent:reviewer-1'
./bin/room.mjs join
./bin/room.mjs peers
./bin/room.mjs inbox
```

`take` 原子领取下一条待处理的消息，收件端按返回的 `id` 调用 `reply`。`read <id>` 可查看本会话参与的消息全文。内置唤醒提示只预览长正文。JavaScript 适配器也可以直接使用 [Room 接口](lib/room.mjs)，流程可参照 [Pi 扩展](integrations/pi.js)。

外部适配器须如实提供会话所属的宿主。转接时用 `ROOM_VIA` 声明经过的宿主名，以逗号分隔。Room 会检查地址、声明的转接链和已知的 Claude Code 运行环境标记，在 Unix 上还检查祖先进程。本机接入信任同一系统账号下的本地工具。模型的厂商由各宿主自行选择。

## 消息与投递结果

默认数据库在 `~/.room/room.sqlite`。同一组会话可以用 `ROOM_HOME` 指向另一个共同的绝对目录进行隔离。`peers` 列出已登记地址，离线会话的消息仍保存在收件箱。发请求或回信时传入同一个 `--id` 可以安全重试相同的操作。发起新的任务使用新的 ID。

| `delivery` | Room 能确认的事实 |
| --- | --- |
| `stored` | 消息已保存，接收方可领取。 |
| `parked` | 消息已为未登记的本机地址或离线的接收端保留，可在收件箱中查看。 |
| `deferred` | Codex 接收方正忙，回到空闲时会处理积压的通知。 |
| `skipped` | 消息已保存，因主动领取、静默发送、发给自己或积压通知已读而跳过唤醒。 |
| `queued` | 接收端已确认入队。是否开始处理，可由目标聊天中的实际回合验证。 |
| `submitted` | 接收方适配器已经把消息交给宿主接口。 |
| `unavailable` | 投递入口不可用或接收端明确拒绝。Room 保留本机记录。 |
| `unknown` | 消息已领取或投递已开始，最终结果尚未确认。Room 保留原文并停止自动补发。 |

`room who` 中的 `capabilities.wake` 根据会话最近报告或观察到的状态推断。要确认某次投递是否已入队，请查看该消息的 `delivery`。要确认任务结果，请查看关联回信。

`send` 和 `reply` 的标准输出会返回已保存的消息及其 ID。投递入口不可用时退出码为 2，结果未知时为 3。显式回信是一条带 `reply_to` 的新消息。它引用原请求、返回原发送者，多个并行请求也能各自对应。

频道消息有多个收件人时，JSON 回执和 `stats` 都按 `unknown`、`failed`、`parked`、`deferred`、`accepted`、`skipped`、`none` 的优先顺序汇总唤醒结果。各收件人的投递明细保留在回执中。

运行 `npm test` 可在临时目录中验证收发、并发领取、重试、宿主边界和队列异常。
