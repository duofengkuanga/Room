const groups = [
  ['会话', [
    ['who', '查找同伴及其项目', 'room who [--lan] [--verbose]'],
    ['sessions', '查看会话名册（同 who）', 'room sessions [--lan] [--verbose]'],
    ['whoami', '查看当前会话的地址和别名', 'room whoami'],
    ['peers', '列出已登记的地址', 'room peers'],
    ['codex-sessions', '查看 Codex 历史记录', 'room codex-sessions [--limit N]'],
    ['join', '登记当前会话', 'room join'],
    ['leave', '取消登记当前会话或指定会话', 'room leave [地址|名字]'],
    ['rename', '设置或清除当前会话别名', 'room rename <名字> [--force]  |  room rename --clear'],
    ['activity', '报告本会话的忙闲状态', 'room activity idle|busy|offline\nroom activity busy --endpoint <loopback-ws-url> --turn-id <turn-id>'],
    ['notify-when-idle', '订阅同伴的空闲通知', 'room notify-when-idle <会话>'],
    ['spawn', '在原生可见终端（优先 iTerm2）拉起新的或恢复的 agy/codex 会话', 'room spawn <目录> [--host agy|codex] [--via iterm|terminal|tmux|rex|headless] [--title 标题] [--resume UUID] [--focus] -- <任务正文>'],
    ['spawned', '查看已通过 spawn 拉起的原生会话状态', 'room spawned [--all] [--json | --human]'],
    ['unwatch', '停止指定 spawn 会话的回合结束通知', 'room unwatch <spawn-id|会话地址>'],
    ['peek', '只读查看本机 agy/codex/pi 会话最近几轮记录（不打断）', 'room peek <会话地址|别名|短ID> [--turns N] [--json | --human]'],
  ]],
  ['消息', [
    ['dm', '给指定会话发任务', 'room dm <地址|名字|宿主.项目> <正文> [--local] [--id ID] [--no-wake | --notify-when-idle]'],
    ['send', '向频道或会话发送消息', 'room send <频道> <正文> [--reply-to 序号] [--codex 目标] [--codex-source 来源]\nroom send <会话地址> <正文>'],
    ['reply', '把结果回给原请求', 'room reply <消息ID> <正文> [--id ID] [--no-wake]'],
    ['wait', '在 Codex 中领取本会话定向请求的回信，默认等待 120 秒', 'room wait <原请求ID> [--timeout-ms 毫秒] [--json | --human]'],
    ['inbox', '查看收件箱与未读线程', 'room inbox [--json]'],
    ['read', '阅读消息全文或频道记录', 'room read <消息ID>\nroom read <频道> [--channel] [--since N] [--peek] [--include-self]'],
    ['watch', '前台持续跟踪 Room 本地频道帖子（订阅飞书请用 room lark watch）', 'room watch <频道> [--since N] [--interval-ms 毫秒] [--include-self]'],
    ['take', '领取下一条待处理消息', 'room take'],
    ['stats', '查看消息量与投递结果', 'room stats [频道]'],
  ]],
  ['安装和诊断', [
    ['agents', '选择需要接入的宿主', 'room agents [--set codex,agy,pi,opencode | none] [--json | --csv]'],
    ['doctor', '检查数据库和所选宿主', 'room doctor [--fix]'],
    ['skill', '安装或刷新所选技能', 'room skill install [--agents codex,agy,pi,opencode | none]'],
    ['version', '显示 Room 版本', 'room version'],
    ['upgrade', '检查或应用更新', 'room upgrade --check\nroom upgrade [--apply]'],
  ]],
  ['设备和外部宿主', [
    ['lan', '发现、配对和管理局域网设备', 'room lan --help'],
    ['lark', '通过本机 lark-cli 收发飞书消息、协作群与个人 Bot 指挥台', 'room lark --help'],
    ['gate', '管理待办审批、离机模式与人工介入钩子（agy / codex）', 'room gate --help'],
    ['agy', '管理 Antigravity 接收端', 'room agy start|serve [--cwd 目录] [--model 模型] [--timeout 秒]\nroom agy status|stop'],
    ['cmux', '管理终端表面与会话的绑定', 'room cmux join|list|leave'],
  ]],
];

export const usage = [
  'Room · 跨会话协作', '用法  room <命令> [选项]', '',
  ...groups.flatMap(([title, entries]) => [title, ...entries.map(([name, description]) =>
    '  ' + name.padEnd(18) + description), '']),
  '查看用法  room help <命令>',
  '显示选项  --human  可读文本    --json  脚本输出',
].join('\n');

export function commandHelp(name) {
  const canonical = name === 'unregister' ? 'leave' : name;
  for (const [, entries] of groups) {
    const entry = entries.find(([command]) => command === canonical);
    if (entry) {
      const lines = [entry[1], '', entry[2]];
      if (['dm', 'send', 'reply'].includes(name)) lines.push('', '发送选项  --as 名字  --id ID  --batch 文件  --no-wake  --notify-when-idle');
      return lines.join('\n');
    }
  }
  return null;
}
