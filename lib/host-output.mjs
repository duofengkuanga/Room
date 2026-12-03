import { singleLine } from './terminal-output.mjs';
import { resolve } from 'node:path';

export const agyUsage = 'room agy start|serve [--cwd <目录>] [--model <模型>] [--timeout <秒>] | status | stop  [--human | --json]';
export const cmuxUsage = 'room cmux join|list|leave  [--human | --json]';

export function showAgy(command, result, mode, cwd) {
  if (mode !== 'human') return console.log(JSON.stringify(result));
  const target = singleLine(result.target);
  if (result.ready) return console.log('Antigravity 接收端已就绪  ' + target + '\n进程  ' + singleLine(result.pid) +
    '\n工作目录  ' + singleLine(resolve(cwd || process.cwd())) +
    (command === 'serve' ? '\n按 Ctrl+C 停止前台接收。' : ''));
  if (!result.running) return console.log('Antigravity 接收端已停止  ' + target);
  const status = {idle:'空闲', working:'处理中', starting:'启动中'}[result.status] ?? result.status;
  console.log('Antigravity 接收端  ' + singleLine(status) + '\n地址  ' + target +
    '\n进程  ' + singleLine(result.pid) + '\n工作目录  ' + singleLine(result.cwd));
}

export function showCmux(command, result, mode) {
  if (mode !== 'human') return console.log(JSON.stringify(result));
  if (command === 'list') {
    if (!result.length) return console.log('没有已绑定的 cmux 窗格。在目标会话中运行 room cmux join。');
    console.log('cmux 窗格绑定');
    for (const row of result) console.log('  surface:' + singleLine(row.surface) +
      (row.ref ? ' (' + singleLine(row.ref) + ')' : '') + ' → ' + singleLine(row.address));
    return;
  }
  console.log((result.joined ? '已绑定' : '本会话未绑定此窗格') + '  ' + singleLine(result.surface) +
    (result.ref ? ' (' + singleLine(result.ref) + ')' : '') + '  ' + singleLine(result.address));
}
