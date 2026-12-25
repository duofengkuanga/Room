import { singleLine } from './terminal-output.mjs';

export function formatSkillInstall(files, labels) {
  if (!files.length) return '当前未选择宿主。\n调整选择  room agents';
  const hosts = [...new Set(files.map(file => file.agent))];
  const lines = ['Room 技能配置 · ' + hosts.length + ' 个宿主'];
  for (const host of hosts) {
    const resources = files.filter(file => file.agent === host).map(file => {
      const kind = file.path.endsWith('/SKILL.md') ? '技能' : host === 'pi' ? '收件扩展' : '收件插件';
      return kind + (file.installed ? '就绪' : '待处理');
    });
    lines.push('  ' + labels[host] + '  ' + resources.join('、'));
  }
  lines.push('', '在所选宿主中重新加载技能。');
  if (hosts.includes('agy')) lines.push('  Antigravity CLI  /skills reload');
  if (hosts.includes('pi')) lines.push('  Pi  /reload');
  return lines.join('\n');
}

export function formatUpgrade(result) {
  if (result.error !== undefined) return '检查更新失败\n当前版本  ' + singleLine(result.current) + '\n原因  ' + singleLine(result.error);
  const source = Boolean(result.branch);
  const title = result.updated ? 'Room 已更新' : result.update_available ? 'Room 有可用更新' : 'Room 无需更新';
  const lines = [title];
  if (source) lines.push('源码分支  ' + singleLine(result.branch));
  const field = source ? '提交' : '版本';
  lines.push((result.updated ? '原' : '当前') + field + '  ' + singleLine(result.current));
  lines.push((result.updated ? '更新至' : source ? '上游提交' : '最新版本') + '  ' + singleLine(result.latest));
  if (result.updated) {
    lines.push(result.skills_refreshed ? '宿主资源  已自动刷新' : '刷新宿主资源  room skill install');
    lines.push('如有飞书守护进程在运行  room lark stop && room lark start');
  } else if (result.update_available) lines.push('应用更新  room upgrade --apply');
  return lines.join('\n');
}
