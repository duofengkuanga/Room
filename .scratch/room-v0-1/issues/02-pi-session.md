# 已打开的 Pi 会话怎样接单、发起任务和回信

Type: prototype
Label: wayfinder:prototype
Status: open

## Question

Pi 的扩展接口能否把任务交给已选中的 TUI，让它在忙碌时保留手头工作，并以自己原有的会话身份主动发起另一项任务或发回结果？

Pi 0.85.1 提供会话生命周期、原生会话 ID、工作目录和自定义工具。候选方式是扩展登记自己的会话，接到消息后使用 `sendMessage` 的 `triggerTurn: true` 和 `deliverAs: "followUp"`。这两个选项分别覆盖空闲时开始处理和忙时排在当前工作之后。由扩展提供发任务和显式回信的工具。[Pi 的会话生命周期](https://github.com/earendil-works/pi/blob/v0.85.1/packages/coding-agent/docs/extensions.md#L393) · [Pi 的投递选项](https://github.com/earendil-works/pi/blob/v0.85.1/packages/coding-agent/docs/extensions.md#L1433)

在两个可区分的测试会话中指定其中一个，分别观察接收方空闲、忙碌时的处理顺序。确认它既能带原请求号回信，也能独立发起新任务。记录会话退出后地址如何失效。完成证据是正确会话实际产生的关联结果，扩展函数返回和本轮变为空闲分别记录。
