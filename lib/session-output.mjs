import { singleLine } from './terminal-output.mjs';

const statuses = new Map([
  ['idle', '空闲'], ['busy', '忙碌'], ['working', '忙碌'], ['needs_input', '等待输入'],
  ['offline', '离线'], ['registered', '已登记'], ['available', '可用'],
]);

function state(value) {
  return statuses.get(value) ?? singleLine(value ?? '未知');
}

function localState(peer) {
  if (peer.active) return peer.status === 'available' ? '活跃' : '活跃 · ' + state(peer.status);
  if (peer.status === 'offline') return '离线';
  if (peer.status === 'registered') return '已登记 · 活跃未确认';
  return '活跃未确认 · 上次记录为' + state(peer.status);
}

const remoteErrors = new Map([
  ['trust-expired', '授权已过期'], ['trust-used-up', '授权次数已用尽'],
  ['rejected', '对端拒绝访问名册'], ['unavailable', '未能取得名册'],
]);

export function formatRoster(entries, devices, verbose) {
  const active = entries.filter(peer => peer.active).length;
  const lines = ['本机名册  ' + entries.length + ' 个会话 · ' + active + ' 个活跃'];
  if (!entries.length) lines.push('在想接入的会话里运行 room join。');
  for (const peer of entries) {
    lines.push('  ' + singleLine(peer.name || peer.id) + (peer.self ? '（自己）' : ''),
      '    ' + singleLine(peer.host) + ' · ' + localState(peer));
    if (peer.project) lines.push('    项目  ' + singleLine(peer.project));
    if (verbose) {
      lines.push('    地址  ' + singleLine(peer.address));
      if (peer.cwd) lines.push('    目录  ' + singleLine(peer.cwd));
    }
  }
  if (devices?.length === 0) lines.push('', '局域网  暂无配对设备');
  for (const device of devices ?? []) {
    lines.push('', '局域网设备  ' + singleLine(device.peer));
    if (device.error) {
      lines.push('  ' + (remoteErrors.get(device.error) ?? singleLine(device.error)));
      continue;
    }
    lines.push('  对端名册  ' + device.entries.length + ' 个会话');
    for (const peer of device.entries) {
      lines.push('  ' + singleLine(peer.address));
      if (peer.label) lines.push('    别名  ' + singleLine(peer.label));
      lines.push('    ' + singleLine(peer.kind) + ' · 对端记录为' + state(peer.status));
    }
    if (device.truncated) lines.push('  名册仅返回部分会话，请使用完整远端地址。');
  }
  return lines.join('\n');
}

export function formatPeers(peers, verbose) {
  const lines = ['名册地址  ' + peers.length + ' 个'];
  for (const peer of peers) {
    lines.push('  ' + singleLine(peer.address) + (peer.self ? '（自己）' : ''),
      '    ' + singleLine(peer.host) + ' · 名册记录为' + state(peer.status));
    if (peer.name) lines.push('    别名  ' + singleLine(peer.name));
    if (verbose && peer.cwd) lines.push('    目录  ' + singleLine(peer.cwd));
  }
  if (peers.length) lines.push('查看活跃状态和项目  room who');
  return lines.join('\n');
}

export function formatHistory(rows) {
  const lines = ['Codex 历史记录  ' + rows.length + ' 条'];
  for (const row of rows) {
    lines.push('  ' + singleLine(row.address), '    记录时间  ' + singleLine(row.timestamp));
  }
  if (rows.length) lines.push('查看当前会话  room who');
  return lines.join('\n');
}

export function formatIdentity(peer, title, details = false) {
  const lines = [title, ...(peer.name ? ['别名  ' + singleLine(peer.name)] : []), '地址  ' + singleLine(peer.address)];
  if (details) {
    lines.push('宿主  ' + singleLine(peer.host), '名册记录  ' + state(peer.status));
    if (peer.cwd) lines.push('工作目录  ' + singleLine(peer.cwd));
  }
  return lines.join('\n');
}

export function formatActivity(result) {
  if (result.turnId) {
    return ['已登记忙碌回合', '会话  ' + singleLine(result.address), '回合  ' + singleLine(result.turnId),
      '授权到期  ' + new Date(result.expires).toISOString()].join('\n');
  }
  return '已上报' + state(result.status) + '\n会话  ' + singleLine(result.address);
}

export function formatIdleNotice(result) {
  const target = '目标  ' + singleLine(result.target);
  if (result.status === 'subscribed') return '已订阅空闲通知\n' + target;
  return ['已保存状态通知', target, '已知状态  ' + state(result.status), '通知 ID  ' + singleLine(result.notice)].join('\n');
}
