# Room LAN

在两台机器上分别运行 `room lan up`。发起配对的一端运行 `room lan pair`，将配对文字交给另一端。另一端使用其中的 `room lan join` 命令。两端核对显示的六位数字，由发起端确认。每个对端的默认信任期为八小时，可使用 `--once`、`--for` 或 `--forever` 选择。

`room lan who` 列出已配对机器上登记的会话。`room dm '宿主:会话@对端标签' '消息'` 发送任务，`room reply <消息ID> '结果'` 按原请求返回。使用 `--no-wake` 仅向远端收件箱提交。收发方分别保留本机记录，远端身份绑定配对公钥指纹。收到已配对设备发来的消息时，接收端只向已经登记的本机会话投递，宿主来源经过 Room 的统一排除检查。

`room lan status` 检查监听状态，`peers` 检查信任期限，`scan` 查询发现应答，`trust` 更新本机授权，`unpair` 撤销授权，`down` 停止服务。`autostart on` 与 `autostart off` 管理当前用户的登录启动项。`--bind 127.0.0.1 --port 0 --no-discover` 适用于本机隔离测试。Room 默认使用 TCP 47890 和 UDP 47891，显式关闭发现时可通过对端地址配对。

升级后，需要接收 LAN 消息的会话可运行 `room join` 或加载本宿主的 Room 适配器。普通 `who` 自动发现的会话保留在本机名册，实际登记后才对已配对设备可见。

带相同 `--id` 重查已发送消息时，Room 核对发件会话、规范目标、正文与静默模式，返回本地保存的远端回执。对端撤销后仍可用完整公钥指纹与规范地址核对。别名改指或消息内容变化会报告 `code: 409`，`existing` 给出既有请求的回执。

## 协议与来源

本目录的配对、加密通道、发现、信任库和服务管理基于 Open Cross-session 提交 `cde65af5c8045a533cdd0fead80c3d450b7186e8`，按 MIT 许可移植为 Node.js 模块。Room 的协议标识是 `room-lan/1`，消息使用 Room 会话地址及消息 ID。`index.mjs`、`bridge.mjs` 和 `runner.mjs` 将网络层接入 Room 的持久收件箱。[上游版本](https://github.com/leeguooooo/open-cross-session/tree/cde65af5c8045a533cdd0fead80c3d450b7186e8) · [上游许可证](LICENSE.upstream)
