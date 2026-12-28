import { quotedBody, singleLine } from '../lib/terminal-output.mjs';

const help = [
  '/room 找个 Pi 审查这次改动，把结论回到这里',
  '/room who',
  '/room inbox',
  '/room dm <地址或名字> <正文>',
  '/room reply <消息 ID> <正文>',
  '/room <中文任务>  ·  /room ask <任务>'
].join('\n');

export async function sendDirect(room, to, text, id, { noWake, local } = {}) {
  if (typeof to === 'string' && to.startsWith('surface:')) {
    const { resolveCmuxTarget } = await import('./hosts/cmux.mjs');
    const resolved = resolveCmuxTarget(to);
    if (!resolved) throw new Error('Unregistered cmux surface.');
    to = resolved;
  }
  if (to.includes('@') && !to.startsWith('lan:') && !local) {
    return (await import('./lan/index.mjs')).remoteDm(room, to, text, { id, noWake });
  }
  return room.dm(to, text, id, { noWake });
}

export async function runRoomSlash(room, args = '') {
  const input = String(args ?? '').trimStart();
  const [, verb = '', rest = ''] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(input) ?? [];
  if (verb === 'ask' && !rest) throw new Error('/room ask <任务>');
  if (verb === 'ask' || /^\p{Script=Han}/u.test(input)) {
    return { prompt: '请使用 Room 技能和当前 Pi 会话的 Room 工具处理我的请求。\n\n' + (verb === 'ask' ? rest : input) };
  }
  if (!input || (!rest && ['who', 'help'].includes(verb))) {
    const peers = (await room.catalog.discover()).filter(p => !p.self)
      .map(p => p.name ? singleLine(p.name) + ' · ' + singleLine(p.address) : singleLine(p.address));
    const lines = ['本会话 ' + singleLine(room.session), '已登记的同行', ...(peers.length ? peers : ['暂无'])];
    if (verb !== 'who') lines.push('', help);
    return { text: lines.join('\n') };
  }
  if (verb === 'inbox' && !rest) {
    const rows = room.inbox().map(m => singleLine(m.id) + ' · ' + singleLine(m.sender) + '\n' + quotedBody(m.body));
    return { text: rows.join('\n\n') || 'Room 收件箱为空。' };
  }
  if (verb !== 'dm' && verb !== 'reply') throw new Error(help);
  const fields = /^(?:"([^"]+)"|([^"\s]+))\s+([\s\S]+)$/.exec(rest);
  if (!fields) throw new Error(verb === 'dm' ? '/room dm <地址或名字> <正文>' : '/room reply <消息 ID> <正文>');
  const target = fields[1] ?? fields[2];
  const message = verb === 'dm' ? await sendDirect(room, target, fields[3]) : await room.reply(target, fields[3]);
  const status = message.wake ?? message.delivery;
  const level = ['unknown', 'unavailable', 'failed'].includes(status) ? 'warning' : 'info';
  return { text: [singleLine(message.id), singleLine(status), message.detail ? singleLine(message.detail) : ''].filter(Boolean).join(' · '), level };
}
