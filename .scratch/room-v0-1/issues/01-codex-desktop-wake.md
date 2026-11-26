# 哪条入口能唤醒原来的 Codex 桌面聊天

Type: prototype
Label: wayfinder:prototype
Status: open

## Question

其他会话发来新任务或回复时，Room 通过哪条本机入口，能让指定且已结束当前回合的 Codex 桌面聊天真正处理消息？首轮原型使用 Pi 作为发送方。

调研时，终端 PATH 上的 Codex 0.164.0 支持按 thread 入队。桌面随包的 0.171.0-alpha.13.2 另有 `queue --resume`。可用应用包内的 `Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex queue --help` 核对。其帮助说明恢复失败会输出警告，命令仍可能成功。这是优先验证的候选入口。上游 OCS 使用的私有 IPC 对同一桌面渲染进程里的第二条聊天有额外要求。[上游桌面路由](https://github.com/leeguooooo/open-cross-session/blob/ea4ed56833c4c235c314e1895f75588c6a2f02a3/src/wake.ts#L514-L594)

验证时从一条可丢弃的桌面聊天开始，记录完整 thread ID，让回合自然结束。发送带唯一请求号和明确来源的消息，记录该聊天是否出现一次消息并产生处理它的新回合。分别验证 Pi 主动发起和 Pi 回复早先请求，再用第二条聊天排查误投。记录宿主版本与单聊天场景的结果。若只观察到入队，就保留这一结论，继续判断可用入口。
