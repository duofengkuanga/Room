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
  ['key-mismatch', '安全警告：对端公钥不匹配，请核查或重新配对'],
  ['rejected', '对端拒绝访问名册'], ['unavailable', '未能取得名册'],
]);

function sortPeers(list) {
  return [...list].sort((a, b) => {
    if (Boolean(a.self) !== Boolean(b.self)) return a.self ? -1 : 1;
    if (Boolean(a.name) !== Boolean(b.name)) return a.name ? -1 : 1;
    const la = singleLine(a.name || a.id || a.address);
    const lb = singleLine(b.name || b.id || b.address);
    return la.localeCompare(lb);
  });
}

const bridgeDescriptions = new Map([
  ['lark', '飞书消息桥接（内部发件通道，非对话会话）']
]);

function appendPeerLines(lines, peer, marker, verbose) {
  const label = singleLine(peer.name || peer.id) + (peer.self ? '（自己）' : '');
  lines.push('  ' + marker + ' ' + label);
  if (peer.title && singleLine(peer.title) !== singleLine(peer.name || peer.id)) {
    lines.push('    标题  ' + singleLine(peer.title));
  }
  lines.push('    ' + singleLine(peer.host) + ' · ' + localState(peer));
  if (peer.project) lines.push('    项目  ' + singleLine(peer.project));
  if (verbose) {
    lines.push('    地址  ' + singleLine(peer.address));
    if (peer.cwd) lines.push('    目录  ' + singleLine(peer.cwd));
  }
}

function summarizeOffline(list) {
  const counts = new Map();
  for (const peer of list) {
    const host = singleLine(peer.host || 'unknown');
    counts.set(host, (counts.get(host) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([host, count]) => `${host} ${count}`)
    .join(' · ');
}

export function formatRoster(entries, devices, verbose) {
  const bridgePeers = sortPeers(entries.filter(peer => peer.host === 'bridge'));
  const sessionEntries = entries.filter(peer => peer.host !== 'bridge');
  const activePeers = sortPeers(sessionEntries.filter(peer => peer.active));
  const registeredPeers = sortPeers(sessionEntries.filter(peer => !peer.active && (peer.status !== 'offline' || peer.self || Boolean(peer.name))));
  const offlinePeers = sortPeers(sessionEntries.filter(peer => !peer.active && peer.status === 'offline' && !peer.self && !peer.name));

  const lines = ['本机名册  ' + sessionEntries.length + ' 个会话 · ' + activePeers.length + ' 个活跃'];
  if (!sessionEntries.length) {
    lines.push('在想接入的会话里运行 room join。');
  } else {
    if (activePeers.length) {
      lines.push('', '在线活跃 (' + activePeers.length + ')');
      for (const peer of activePeers) appendPeerLines(lines, peer, '●', verbose);
    }
    if (registeredPeers.length) {
      lines.push('', '已登记 (' + registeredPeers.length + ')');
      for (const peer of registeredPeers) appendPeerLines(lines, peer, peer.status === 'offline' ? '○' : '◌', verbose);
    }
    if (offlinePeers.length) {
      if (verbose) {
        lines.push('', '离线历史 (' + offlinePeers.length + ')');
        for (const peer of offlinePeers) appendPeerLines(lines, peer, '○', verbose);
      } else {
        lines.push('', '离线历史 (' + offlinePeers.length + ')  ' + summarizeOffline(offlinePeers) + '（room who --verbose 查看全部）');
      }
    }
  }
  if (bridgePeers.length && verbose) {
    lines.push('', '内部桥接 (' + bridgePeers.length + ')');
    for (const peer of bridgePeers) {
      const desc = bridgeDescriptions.get(peer.session) || '内部消息桥接通道（非对话会话）';
      lines.push('  · ' + singleLine(peer.name || peer.id) + '  ' + desc, '    地址  ' + singleLine(peer.address));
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

export function formatLeave(result) {
  const lines = [result.removed ? '已取消登记' : '会话未登记'];
  if (result.name) lines.push('别名  ' + singleLine(result.name));
  lines.push('地址  ' + singleLine(result.address));
  if (result.historyRetained) lines.push('账本  已保留历史消息，不再出现在名册中');
  const lark = result.unbound?.lark;
  if (lark) {
    const parts = [];
    if (lark.watches) parts.push('监听 ' + lark.watches + ' 个');
    if (lark.partyMembers) parts.push('协作群 ' + lark.partyMembers + ' 个');
    if (lark.partyAsks) parts.push('待决询问 ' + lark.partyAsks + ' 个');
    if (lark.hubTargets) parts.push('指挥台默认接单 ' + lark.hubTargets + ' 个');
    if (parts.length) lines.push('飞书解绑  ' + parts.join(' · '));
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
