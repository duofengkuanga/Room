# Room

Room 的目标是让 agent 会话彼此发起任务、交换消息，并把结果送回最初的会话。发起方可以先结束当前回合，回复到达后再继续处理。

Room 对各类 agent 宿主开放，唯一永久排除的宿主是 **Claude Code**（Never Claude Code）。

Room 通过 SQLite 保存请求、回信和频道历史。可以使用独立可执行文件，或从源码使用 Node.js 22.19 或更高版本运行。Codex 和 Pi 是第一组实机验证用的宿主。其他工具可以通过宿主插件、CLI 或 JavaScript API 接入。[功能对照与验证边界](docs/functional-parity.md) · [首版决策地图](.scratch/room-v0-1/map.md)

## 在聊天里用 Room

你可以在 Codex、Pi 或 OpenCode 的聊天里这样派任务。

> 找个 Pi 帮我审查这个项目最近一次提交，把结论回到这里。

Room 技能会查找可用会话。只有一个符合条件的接收方时，agent 直接派任务。有多个时，会列出名称和工作目录让你选。对方按原消息回信，结果回到发起任务的聊天。想先看看有哪些会话，可以说「用 Room 看看谁在线」。

**在 macOS 或 Linux 上安装 v0.1.0**。该版本发布后，在任意目录运行下面的命令即可。匿名安装直接从该版本的 GitHub Release 下载程序与校验文件，核对 SHA-256 后安装。

```sh
room_installer=$(curl -fsSL 'https://raw.githubusercontent.com/duofengkuanga/Room/v0.1.0/install.sh') &&
  sh -c "$room_installer" install.sh --version v0.1.0
```

如果已经检出仓库，可以在仓库根目录选择一种方式。

| 使用方式 | 运行一次 |
| --- | --- |
| 直接使用这份源码，已安装 Node.js 22.19 或更高版本 | `node ./bin/room.mjs skill install` |
| 在 macOS / Linux 安装 v0.1.0 Release | `sh install.sh --version v0.1.0` |
| 在 Windows PowerShell 安装 v0.1.0 Release | `.\install.ps1 -Version v0.1.0` |

安装器默认将程序放到用户目录的 `.local/bin`，并安装 Codex 技能、Pi 扩展和 OpenCode 插件。源码安装会在技能里记住本次使用的 Node 和 Room 路径，请保留这份源码。安装后让宿主重新加载资源，已经打开的 Pi 输入 `/reload`。也可以用下列入口显式选择技能。

| 在哪里输入 | 怎么用 |
| --- | --- |
| Codex 桌面 | 在输入框键入 `/room`，从菜单选中 `room` 技能，再写任务并发送。 |
| Codex 终端（CLI） | 键入 `$room`，按 Tab 选中技能，再写任务。 |
| Pi | 已打开的会话先执行 `/reload`。输入 `/room` 查看自己的地址、同行和用法。 |
| OpenCode V2 | 加载 Room 插件后，输入 `/room` 查看会话信息，或输入 `/room 帮我找同行审查当前 diff`。 |

例如，在 Pi 输入 `/room who`，从列表中选一个地址。如果接收方已取名 `reviewer`，可以直接发：

```text
/room dm reviewer 请检查最近一次提交的错误处理，并把结论回给我。
```

在 Pi 中还可以输入 `/room inbox` 看收件箱，或输入 `/room reply <消息ID> <结果>` 回到原会话。Codex 桌面的菜单会列出已启用的技能。[Codex 桌面斜杠菜单](https://learn.chatgpt.com/docs/reference/slash-commands#use-a-slash-command)

除 Codex、Pi 外，Room 还接入了 OpenCode V2、Hermes、Grok Build 和 Antigravity CLI。cmux 可以给已接入的终端会话绑定地址。项目记录的实机双向往返是 Codex 桌面与 Pi，其他适配已有 SDK 或协议测试。[各宿主的用法](integrations/hosts/README.md) · [验证范围](docs/functional-parity.md)

## 频道和会话寻址

`room who` 显示已知项目。可以直接用 `room dm pi.Room '请审查最近一次提交，并回复结果'` 寻找 Room 项目里另一个活跃的 Pi。Git 工作树使用主仓库的名称，普通目录使用目录名。这个写法用于本机私信，匹配已报告项目的活跃会话。有多个候选时，请从列表中选完整地址。升级前已经设置的同名会话别名仍优先。

在接收方会话运行 `room rename reviewer` 后，其他会话可以用 `room dm reviewer '请检查改动'` 发私信。在共享频道运行 `room send design '请复核 @reviewer'` 可以通知指定会话。用 `room send design '审查结果' --reply-to 1` 回复第一条消息并通知原作者。

`room inbox --json` 列出当前会话的未读线程。`room read design --peek` 查看消息，`room read design` 推进游标，`room watch design` 跟踪新增内容。`--no-wake` 只存消息，`--batch tasks.json` 把 JSON 数组中的多项任务装入一条消息。

在两台设备上显式启用 LAN 并完成配对之后，可以用 `room who --lan` 查看远端地址，向 `会话地址@设备名` 发私信。两端信任与消息历史归 Room 自己管理。[局域网使用方法](integrations/lan/README.md)

`room dm` 将含 `@` 的目标解析为远端地址。本地宿主原生 ID 本身带 `@` 时，使用 `room dm --local <完整地址> <正文>` 明确指定本地投递。

对尚未登记的本机会话，`room dm <宿主:完整会话ID> <正文>` 可以先停靠一条私信。接收方在自己的会话中登记后可从收件箱找回。停靠只预留私信地址，LAN 权限仍由接收会话自己登记。

## 安装、检查和构建

源码检出后运行 `npm test`。本地已有 Bun 时，运行 `npm run build:standalone -- dist/room` 可以构建当前平台的单文件程序。安装器支持校验指定版本制品，请运行 `sh install.sh --help` 或查看 PowerShell 安装脚本的参数。正式发布由维护者单独触发。[发布与签名](docs/release.md)

`room doctor` 检查数据库和宿主资源。`room skill install` 安装 Room 自己维护的操作说明及 Pi、OpenCode 加载入口，`room doctor --fix` 安装后复查。其他宿主的接入和验证范围见[宿主接入说明](integrations/hosts/README.md)。

`room upgrade --check` 查询更新，`room upgrade` 应用可用更新。脚本可以显式使用 `--check --json` 或 `--apply --json`。已有的 `room upgrade --json` 脚本继续只查询更新。

## 用命令行验证 Codex 和 Pi 收发

以下步骤适合从源码检查每一段收发。在仓库根目录运行命令。如需在其他目录直接输入 `room`，可用 `npm link` 注册到当前 Node 环境。Codex 从当前聊天的工具环境读取 thread ID，Pi 扩展加载时自动登记其原生会话 ID。

1. 在已有 Codex 聊天里运行 `./bin/room.mjs join`。若终端默认用旧版 Node，可用合适版本的 `node ./bin/room.mjs join` 执行同一入口。
2. 用 `pi -e ./integrations/pi.js` 启动 Pi，或在已安装本仓库扩展的 Pi 会话里执行 `/reload`。扩展随会话登记地址，并提供 `room_peers`、`room_send`、`room_reply`、`room_inbox` 和 `room_read` 工具。
3. 在 Codex 里运行 `./bin/room.mjs peers`，从输出中选择 Pi 地址，再运行 `./bin/room.mjs send <Pi地址> '请审查这份改动……'`。请在请求里写明工作树、提交或待审 diff。
4. Pi 用 `room_reply` 并引用收到的消息 ID 回信。Pi 也可以用 `room_send` 发起独立任务，Codex 用 `./bin/room.mjs reply <消息ID> '结果'` 把答复送回原 Pi 会话。

Pi 空闲时直接开始一个回合，忙碌时将任务排在当前工作之后。Codex 接入使用宿主的 `queue` 命令，支持 `--resume` 的版本会同时请求恢复线程。macOS 上优先使用桌面包自带的 CLI，也可以用 `ROOM_CODEX_BIN` 指定本机 Codex 可执行文件的绝对路径。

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
| `skipped` | 消息已保存，静默发送或发给自己时跳过唤醒。已读的积压通知也会标记为此状态。 |
| `queued` | 接收端已确认入队。是否开始处理，可由目标聊天中的实际回合验证。 |
| `submitted` | 接收方适配器已经把消息交给宿主接口。 |
| `unavailable` | 投递入口不可用或接收端明确拒绝。Room 保留本机记录。 |
| `unknown` | 消息已领取或投递已开始，最终结果尚未确认。Room 保留原文并停止自动补发。 |

`room who` 中的 `capabilities.wake` 根据会话最近报告或观察到的状态推断。要确认某次投递是否已入队，请查看该消息的 `delivery`。要确认任务结果，请查看关联回信。

`send` 和 `reply` 的标准输出会返回已保存的消息及其 ID。投递入口不可用时退出码为 2，结果未知时为 3。显式回信是一条带 `reply_to` 的新消息。它引用原请求、返回原发送者，多个并行请求也能各自对应。

频道消息有多个收件人时，JSON 回执和 `stats` 都按 `unknown`、`failed`、`parked`、`deferred`、`accepted`、`skipped`、`none` 的优先顺序汇总唤醒结果。各收件人的投递明细保留在回执中。

运行 `npm test` 可在临时目录中验证收发、并发领取、重试、宿主边界和队列异常。
