# Room

Room 的目标是让 agent 会话彼此发起任务、交换消息，并把结果送回最初的会话。发起方可以先结束当前回合，回复到达后再继续处理。

Room 对各类 agent 宿主开放，唯一永久排除的宿主是 **Claude Code**（Never Claude Code）。

项目目前处于首版设计阶段。第一组验证样例是在同一台 Mac 上，让 Codex 和 Pi 各发起一次任务，并在原会话里收到回复。[首版决策地图](.scratch/room-v0-1/map.md) · [待验证的问题](.scratch/room-v0-1/issues/)
