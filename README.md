# Room

Room 的目标是让 agent 会话彼此发起任务、交换消息，并把结果送回最初的会话。发起方可以先结束当前回合，回复到达后再继续处理。

Room 对各类 agent 宿主开放，唯一永久排除的宿主是 **Claude Code**（Never Claude Code）。

当前原型通过本机 SQLite 收件箱保存请求和回信，使用 Node.js 22.19 或更高版本的内置 SQLite 模块。Codex 和 Pi 是第一组实机验证用的宿主。其他工具可以用同一套 CLI 或 JavaScript 接口接入。[首版决策地图](.scratch/room-v0-1/map.md)

## 在 Codex 和 Pi 之间试用

在仓库根目录运行以下命令。要在其他工作目录使用 `room`，可在本仓库执行 `npm link` 注册到当前 Node 环境。Codex 里的命令从该聊天的工具环境读取完整 thread ID，Pi 扩展从当前终端会话读取原生会话 ID。每个会话先登记自己的地址。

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

外部适配器须如实提供会话所属的宿主。转接时用 `ROOM_VIA` 声明经过的宿主名，以逗号分隔。Room 会检查地址、声明的转接链和已知的 Claude Code 运行环境标记，在 Unix 上还检查祖先进程。此原型的信任边界是同一系统账号下的本地工具。模型的厂商由各宿主自行选择。

## 消息与投递结果

默认数据库在 `~/.room/room.sqlite`。同一组会话可以用 `ROOM_HOME` 指向另一个共同的绝对目录进行隔离。`peers` 列出已登记地址，离线会话的消息仍保存在收件箱。发请求或回信时传入同一个 `--id` 可以安全重试相同的操作。发起新的任务使用新的 ID。

| `delivery` | Room 能确认的事实 |
| --- | --- |
| `stored` | 消息已保存，接收方可领取。 |
| `queued` | Codex 的入队命令成功。是否开始处理，可由目标聊天中的实际回合验证。 |
| `submitted` | 接收方适配器已经把消息交给宿主接口。 |
| `unavailable` | Room 未能启动兼容的 Codex 投递入口，原文在收件箱中。 |
| `unknown` | 消息已领取或投递已开始，最终结果尚未确认。Room 保留原文并停止自动补发。 |

`send` 和 `reply` 的标准输出会返回已保存的消息及其 ID。投递入口不可用时退出码为 2，结果未知时为 3。显式回信是一条带 `reply_to` 的新消息。它引用原请求、返回原发送者，多个并行请求也能各自对应。

运行 `npm test` 可在临时目录中验证收发、并发领取、重试、宿主边界和队列异常。
