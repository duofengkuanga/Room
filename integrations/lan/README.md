# Room LAN

在两台使用 Apple 芯片的 Mac 上分别运行 `room lan up`。发起配对的一端运行 `room lan pair`，将配对文字交给另一端。另一端使用其中的 `room lan join` 命令。两端核对显示的六位数字，由发起端确认。每个对端的默认信任期为八小时，可使用 `--once`、`--for` 或 `--forever` 选择。

`room lan who` 列出已配对机器上登记的会话。`room dm '宿主:会话@对端标签' '消息'` 发送任务，`room reply <消息ID> '结果'` 按原请求返回。使用 `--no-wake` 仅向远端收件箱提交。收发方分别保留本机记录，远端身份绑定配对公钥指纹。收到已配对设备发来的消息时，接收端只向已经登记的本机会话投递，宿主来源经过 Room 的统一排除检查。

每台机器最多显示 200 个会话。名册截断时，JSON 输出带有 `truncated: true`，发送消息需使用完整地址，例如 `room dm 'pi:完整会话ID@对端标签' '消息'`。
跨机器收发和回信使用名册登记的会话 ID 拼写，包含大小写。使用名册别名发送时，Room 会自动采用对应的完整地址。

接收端在一条新消息即将提交时扣减一次限次授权。SQLite 明确回滚时会退还次数。对已经保存的相同请求，接收端核对有效授权后返回原回执。授权文件与消息数据库分别落盘，如果进程恰好在扣减与提交之间退出，这一次会保持已用，可在核对收件记录后用 `room lan trust` 续授。

`room lan status` 检查监听状态，`peers` 检查信任期限，`scan` 查询发现应答，`approve` / `reject` 确认或拒绝无交互配对请求，`trust` 更新本机授权，`unpair` 撤销授权，`down` 停止服务。`autostart on` 与 `autostart off` 管理当前用户的 macOS LaunchAgent。`--bind 127.0.0.1 --port 0 --no-discover` 适用于本机隔离测试。Room 默认使用 TCP 47890 和 UDP 47891，显式关闭发现时可通过对端地址配对。

在终端运行 `room lan status` 可查看监听地址和进程，`--verbose` 补充版本和启动时间。通过管道也需要这份摘要时加 `--human`。脚本使用 `--json` 获取结构化结果。启用 `--json` 时，`pair` 与 `join` 将供操作者核对的提示写到标准错误，标准输出留给最终的 JSON 回执。

升级后，需要接收 LAN 消息的会话可运行 `room join` 或加载本宿主的 Room 适配器。普通 `who` 自动发现的会话保留在本机名册，实际登记后才对已配对设备可见。

带相同 `--id` 重查已发送消息时，Room 核对发件会话、规范目标、正文与静默模式，返回本地保存的远端回执。对端撤销后仍可用完整公钥指纹与规范地址核对。别名改指或消息内容变化会报告 `code: 409`，`existing` 给出既有请求的回执。

## 协议与来源

本目录的配对、加密通道、发现、信任库和服务管理基于 Open Cross-session 提交 `cde65af5c8045a533cdd0fead80c3d450b7186e8`，按 MIT 许可移植为 Node.js 模块。Room 的协议标识是 `room-lan/1`，消息使用 Room 会话地址及消息 ID。`index.mjs`、`bridge.mjs` 和 `runner.mjs` 将网络层接入 Room 的持久收件箱。[上游版本](https://github.com/leeguooooo/open-cross-session/tree/cde65af5c8045a533cdd0fead80c3d450b7186e8) · [上游许可证](LICENSE.upstream)
