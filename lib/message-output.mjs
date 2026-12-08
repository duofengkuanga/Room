import { privateChannel, singleLine, terminalBody } from './terminal-output.mjs';
import { waitedReplyDetail } from './channels.mjs';
import { remoteResult } from '../integrations/lan/index.mjs';

const states = new Map(Object.entries({
  stored: '等待领取', parked: '已停靠', deferred: '已延后', queued: '已入队',
  submitted: '已提交宿主', accepted: '宿主已接纳', skipped: '已跳过唤醒',
  failed: '投递失败', unavailable: '投递入口不可用', unknown: '投递结果未知', none: '无定向唤醒'
}));
const status = value => states.get(value) ?? states.get('unknown');
const aggregateStatus = value => value === 'parked' || value === 'stored' ? '留存／待领取' : status(value);
const reasons = new Map([
  [waitedReplyDetail, '接收会话已通过 room wait 领取回信'],
  ['Codex accepted the active-turn input.', '已通过 Steer 追加到 Codex 当前回合'],
  ['Active-turn input outcome unknown; do not resend.', '未收到明确的 Steer 回执，请勿重发'],
  ['Peer trust is inactive.', '对端授权已失效'],
  ['Paired peer unavailable.', '无法连接配对设备'],
  ['Peer refused this machine.', '对端拒绝与本机连接'],
  ['Remote request refused.', '对端拒绝了这次请求'],
  ['Remote commit unknown; do not resend.', '未收到有效的远端保存回执'],
  ['agy receiver is offline.', 'Antigravity 接收端离线'],
  ['Codex queue is unavailable.', 'Codex 队列不可用'],
  ['Could not locate a compatible Codex queue command.', '未找到兼容的 Codex 队列命令'],
  ['Codex accepted the queue command; wake is unconfirmed.', 'Codex 已接纳入队命令，会话唤醒尚未确认'],
  ['Codex accepted the queue command with a diagnostic; wake is unconfirmed.', 'Codex 已接纳入队命令并返回诊断，会话唤醒尚未确认'],
  ['Queue outcome unknown; do not resend.', '未收到明确的入队回执'],
  ['Codex could not start.', '未能启动 Codex']
]);

function receipt(row) {
  return !row.remote && row.recipient?.startsWith('lan:') ? remoteResult(row) : row;
}

function deliveryHeading(row) {
  if (row.remote) {
    if (row.remote_stored === null) return '本机已保存 · 远端保存未确认';
    if (row.remote_stored === false) return '本机已保存 · 远端未保存';
    // The LAN bridge records remote "stored" locally as "submitted".
    const state = row.wake === 'parked' && row.delivery === 'submitted' ? 'stored' : row.delivery;
    return '本机已保存 · 远端已保存 · ' + status(state);
  }
  if (!row.deliveries) return '已保存 · ' + status(row.delivery);
  const failed = value => value === 'failed' || value === 'unavailable';
  const partial = failed(row.wake) && row.deliveries.some(d => !failed(d.delivery));
  return '已保存 · 频道投递汇总  ' + (partial ? '部分投递失败' : aggregateStatus(row.wake));
}

function channelPosition(channel, seq) {
  return '#' + singleLine(channel) + '  序号 ' + singleLine(seq);
}

function reason(row) {
  if (!row.detail || (row.remote && row.remote_stored === true)) return '';
  return reasons.get(row.detail) ?? singleLine(row.detail);
}

function recipientLine(delivery) {
  const row = receipt(delivery);
  const state = row.remote ? deliveryHeading(row) : status(row.delivery);
  const detail = reason(row);
  return '  ' + singleLine(row.recipient) + '  ' + state + (detail ? ' · ' + detail : '');
}

export function readHint(row, as, byChannel = Array.isArray(row.deliveries)) {
  const actor = as && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(as) ? ' --as ' + as : '';
  if (byChannel && typeof row.channel === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(row.channel) &&
      Number.isSafeInteger(row.seq) && row.seq >= 1) {
    return '检查  room read ' + row.channel + ' --peek --include-self --since ' + (row.seq - 1) + actor;
  }
  if (typeof row.id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(row.id)) return '检查  room read ' + row.id + actor;
  return '请查看此消息的本地记录。';
}

function metadata(row, parentId, verbose) {
  const lines = ['消息  ' + singleLine(row.id)];
  if (row.sender || row.from) lines.push('发件人  ' + singleLine(row.sender ?? row.from));
  if (row.recipient) lines.push('目标  ' + singleLine(row.recipient));
  if (row.local_channel) lines.push('本地频道  ' + channelPosition(row.local_channel, row.local_seq));
  if (row.channel && (verbose || row.remote || !privateChannel(row.channel) || row.wake === 'unknown' ||
      ['unknown', 'unavailable', 'failed'].includes(row.delivery))) {
    lines.push((row.remote ? '远端频道  ' : '频道  ') + channelPosition(row.channel, row.seq));
  }
  if (parentId || (row.recipient && row.reply_to)) lines.push('回复消息  ' + singleLine(parentId || row.reply_to));
  const seq = row.reply_to_seq ?? (row.from ? row.reply_to : null);
  if (seq != null) lines.push('回复序号  ' + singleLine(seq));
  return lines;
}

export function formatReceipt(result, {target, parentId, quiet, as, batchItems, verbose} = {}) {
  const row = receipt(result);
  if (row.conflict) {
    const lines = ['消息 ID 冲突 · 已有本地记录，本次请求未确认保存', '消息  ' + singleLine(row.id),
      '请求目标  ' + singleLine(target), '已有记录的目标  ' + singleLine(row.existing.recipient)];
    if (row.existing.recipient.startsWith('lan:')) {
      const saved = row.existing.stored;
      lines.push('已有记录  ' + (saved === true ? '远端已保存' : saved === false ? '远端未保存' : '远端保存未确认'));
    }
    if (row.existing.channel) lines.push('已有记录频道  ' + channelPosition(row.existing.channel, row.existing.seq));
    lines.push(readHint(row, as));
    return lines.join('\n');
  }
  const lines = [deliveryHeading(row), ...metadata(row, parentId, verbose)];
  if (quiet) lines.push('模式  静默发送');
  if (batchItems) lines.push('批量任务  ' + batchItems + ' 项');
  const detail = reason(row);
  if (detail) lines.push('投递说明  ' + detail);
  if (row.remote && target && !parentId && target !== row.recipient) lines.push('寻址  ' + singleLine(target));
  if (row.deliveries?.length) {
    lines.push('接收方', ...row.deliveries.map(recipientLine));
  }
  if (row.unmatched?.length) lines.push('未匹配的提及  ' + row.unmatched.map(singleLine).join('、'));
  if (row.idle) {
    for (const sub of Array.isArray(row.idle) ? row.idle : [row.idle]) lines.push('已请求空闲通知  ' + singleLine(sub.target));
  }
  if (row.wake === 'unknown' || row.delivery === 'unknown' || row.remote_stored === null) lines.push(readHint(row, as));
  return lines.join('\n');
}

export function formatMessage(message, claimed = false, verbose = false) {
  if (!message) return '暂无可领取的消息。';
  const row = receipt(message);
  const lines = [claimed ? '已领取 · 待处理' : deliveryHeading(row), ...metadata(row, null, verbose)];
  if (row.created_at) lines.push('时间  ' + singleLine(row.created_at));
  const detail = reason(row);
  if (detail) lines.push('投递说明  ' + detail);
  lines.push('', terminalBody(row.body));
  return lines.join('\n');
}

export function formatInbox(threads, verbose = false) {
  if (!threads.length) return '收件箱没有未读消息。';
  return threads.map(row => {
    const channel = privateChannel(row.channel) ? '私信' : '#' + singleLine(row.channel);
    const lines = [[channel, singleLine(row.lastFrom), row.unread + ' 条未读'].join(' · '),
      singleLine(row.preview.replace(/(?:\r?\n)+/g, ' '))];
    if (row.messageId) lines.push('消息 ID  ' + singleLine(row.messageId));
    if (verbose) lines.push('频道  ' + channelPosition(row.channel, row.lastSeq));
    else if (!row.messageId) lines.push('序号  ' + singleLine(row.lastSeq));
    return lines.join('\n');
  }).join('\n\n');
}

export function formatPost(row, includeSelf, watching = false) {
  const head = [singleLine(row.ts), channelPosition(row.channel, row.seq), singleLine(row.from)];
  if (row.reply_to != null) head.push('回复 #' + singleLine(row.reply_to));
  const body = row.self && !includeSelf ? '（自己的消息，可用 --include-self 查看）'
    : watching ? singleLine(row.body) : terminalBody(row.body);
  if (watching) return head.join('  ') + '  ' + body;
  const lines = [head.join('  '), body];
  if (row.delivery?.length) {
    lines.push('接收方', ...row.delivery.map(d => recipientLine({recipient:d.to, delivery:d.status, detail:d.detail})));
  }
  return lines.join('\n');
}

export function formatStats(data, channel) {
  const counts = values => Object.entries(values).filter(([, n]) => n > 0)
    .map(([key, n]) => aggregateStatus(key) + ' ' + n).join('、') || '无';
  return ['消息统计  ' + (channel === undefined ? '所有可见频道' : '#' + singleLine(channel)),
    '消息数  ' + data.messages,
    '投递次数  ' + data.deliveryAttempts,
    '消息结果  ' + counts(data.outcomes),
    '投递结果  ' + counts(data.deliveryOutcomes),
    '批量消息  ' + data.batchedMessages + ' 条，包含 ' + data.batchItems + ' 项任务',
    '合并通知  ' + data.coalescedMessages + ' 条消息，共 ' + data.coalescedDeliveries + ' 次投递'
  ].join('\n');
}
