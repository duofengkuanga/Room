# Open Cross-session 功能对照

比较基准为 Open Cross-session 0.9.24，提交 `cde65af5c8045a533cdd0fead80c3d450b7186e8`。Room 独立运行，使用自己的 SQLite 数据、地址和配对协议。Claude Code 及其专用启动、身份继承和权限修复功能永久排除。[上游源码](https://github.com/leeguooooo/open-cross-session/tree/cde65af5c8045a533cdd0fead80c3d450b7186e8)

| 功能 | Room 的入口或实现 | 验证范围 |
| --- | --- | --- |
| 会话身份、花名册、改名和短地址 | `who`、`whoami`、`rename`；地址有歧义时要求完整地址 | CLI 用例覆盖名字占用、身份与路由。Codex 支持读取本地运行记录和进程持有者信息 |
| 私信、离线留存、原路回信 | `dm`、`reply`、`inbox`，原版 Room 的定向 `send` 继续可用 | 原型已在 Codex 桌面和 Pi TUI 实测双向往返 |
| 多方频道 | `send <频道>`、提及、`--reply-to`、`read`、`watch`、游标、重放和未读线程 | CLI 与存储测试覆盖并发、取消、私信隔离、定向唤醒及旧 Room 数据 |
| 静默、批处理、诊断与流量 | `--no-wake`、`--batch`、`stats`、`doctor [--fix]`、`--json` | 检查记录、批量计数和结果未知后的不重发 |
| 忙闲和通知 | `notify-when-idle`、`activity`、忙时合并；宿主适配器上报状态 | 可观测状态取决于具体宿主，入队和工作完成分别记录 |
| Codex 与 Pi | Codex 支持按请求领取、活动回合 Steer 和队列兜底。Pi 使用正式扩展和 follow-up | 隔离测试覆盖并发领取、公开 App Server 连接、回合匹配、断线与队列回退。桌面版能否即时追加取决于活动回合是否可见 |
| OpenCode、Hermes、Grok Build | OpenCode V2 插件、Hermes 已授权的聊天插件、Grok 本机 leader 队列 | SDK/协议夹具；第三方宿主实机尚待验收 |
| Antigravity | 交互窗口执行 Room 命令时自动登记本机 `agentapi` 端点，支持跨会话实时推送唤醒与 `room who` 活跃发现；`agy start/status/stop` 提供无界面独立接收端 | 已在 Apple Silicon Mac 实测 `agy agentapi send-message` 毫秒级直达活跃交互窗口，并覆盖隔离夹具测试；无界面接收端已实测 Codex 派发设计任务并自动回信 |
| cmux | `cmux join/list/leave` 把 surface 绑定到实际宿主的会话地址，投递沿用该宿主通道 | 显式绑定和隔离用例；未登记的任意终端窗口不能直接唤醒 |
| 局域网 | 发现、人工配对、双向认证、加密、有效期与单次授权、远端名册、DM/静默/回信、自启动 | 两个隔离实例的环回测试；跨机器、跨系统及登录启动项需要实机验收 |
| 分发 | Apple Silicon 原生单文件，按版本校验安装，默认选择 Codex 和 agy；`room agents` 可改选，`doctor` 按所选宿主诊断 | 安装、改选和隔离收发均有验收入口。[发布说明](release.md) · [终端设计](terminal-ui.md) |

## 接入与已知差异

- Room 的默认信任边界是同一系统账号的本地工具，以及显式配对的设备。第三方转接必须保留实际宿主来源。Claude Code 的排除同样适用于这些路径。
- 已登记的通用宿主可以主动取信。原生唤醒、忙时处理和空闲通知依据该宿主实际提供的能力。Room 只从本地账本或明确的宿主回报确定已读与回信。
- Codex 接入保留 Room 来源标记。公开服务未加载目标聊天时可用 [`room wait` 主动领取](../README.md#在-codex-中等待回信)，也可等候宿主队列投递。Room 不访问桌面私有 IPC。
- Room 的 `read <消息ID>` 能读取完整单条消息，`read <频道>` 使用频道游标。同时需要消解名称时可加 `--channel`。`inbox --json` 列未读线程，既有的 `inbox` 保留原始消息列表。
- 上游旧工作区历史继承主要用于 Claude Code。新版 Room 首次打开旧数据库时扫描已有消息，补齐对应的私信频道。之后通过 SQLite 触发器记录旧客户端新增的消息 ID，下次开库只补录这些消息。两套产品的历史文件和 LAN 对端分开管理。

[局域网协议与来源](../integrations/lan/README.md)
