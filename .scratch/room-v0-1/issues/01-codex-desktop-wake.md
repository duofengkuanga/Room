# 哪条入口能唤醒原来的 Codex 桌面聊天

Type: prototype
Label: wayfinder:prototype
Status: open

## Question

其他会话发来新任务或回复时，Room 通过哪条本机入口，能让指定且已结束当前回合的 Codex 桌面聊天真正处理消息？首轮原型使用 Pi 作为发送方。

调研时，终端 PATH 上的 Codex 0.164.0 支持按 thread 入队。桌面随包的 0.171.0-alpha.13.2 另有 `queue --resume`。可用应用包内的 `Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex queue --help` 核对。其帮助说明恢复失败会输出警告，命令仍可能成功。这是优先验证的候选入口。上游 OCS 使用的私有 IPC 对同一桌面渲染进程里的第二条聊天有额外要求。[上游桌面路由](https://github.com/leeguooooo/open-cross-session/blob/ea4ed56833c4c235c314e1895f75588c6a2f02a3/src/wake.ts#L514-L594)

验证时从一条可丢弃的桌面聊天开始，记录完整 thread ID，让回合自然结束。发送带唯一请求号和明确来源的消息，记录该聊天是否出现一次消息并产生处理它的新回合。分别验证 Pi 主动发起和 Pi 回复早先请求，再用第二条聊天排查误投。记录宿主版本与单聊天场景的结果。若只观察到入队，就保留这一结论，继续判断可用入口。

## 原型实测

2026 年 11 月 26 日，在 macOS 的一条专用 Codex 桌面聊天中验证了随包 CLI 0.171.0-alpha.13.2。发起审查的回合结束之后才允许 Pi 回信。原聊天在新回合复述了 Pi 的审查标记。Pi 随后发起另一项任务，Codex 通过 Room 回信。两条 Room 消息在该聊天的输入记录中各出现一次，两个回复都关联到各自的原请求。

独立探针的 `queue --resume` 同时报告入队成功和已有活动写入者。随后在原聊天观察到了处理标记的新回合。原型因此把命令成功记为 `queued`，把关联回信作为独立证据。此次只向专用测试聊天投递，其他桌面版本和多聊天组合仍待验证。
