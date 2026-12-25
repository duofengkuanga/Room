import { agentLabels } from './agents-ui.mjs';
import { isStandaloneRuntime } from './identity.mjs';
import { singleLine } from './terminal-output.mjs';

const reasons = { missing:'缺失', outdated:'需要更新', conflict:'文件冲突' };

export function formatDoctor(status) {
  const runtime = isStandaloneRuntime()
    ? '独立版' : 'Node ' + singleLine(status.node);
  const hosts = status.agents.map(agent => ({
    agent, issues:status.skills.filter(skill => skill.agent === agent && !skill.installed),
  }));
  const ready = hosts.filter(host => !host.issues.length).length;
  const lines = [
    status.ok ? 'Room 检查通过' : 'Room 需要处理',
    'Room ' + singleLine(status.version) + ' · Apple Silicon · ' + runtime,
    '',
    '数据库  ' + (status.database === 'ok' ? '正常' : '异常（详见 room doctor --json）'),
    '已登记会话  ' + status.registered,
    '',
    hosts.length ? '宿主资源  ' + ready + '/' + hosts.length + ' 就绪' : '宿主资源  未选择',
  ];
  let hasConflict = false;
  for (const { agent, issues } of hosts) {
    lines.push('  ' + agentLabels[agent] + (issues.length ? '  待处理' : '  就绪'));
    for (const { path, reason } of issues) {
      const label = path.endsWith('/SKILL.md') ? 'Room 技能' : agent === 'pi' ? '收件扩展' : '收件插件';
      lines.push('    ' + label + '  ' + (reasons[reason] ?? '待修复'));
      if (reason === 'conflict') {
        hasConflict = true;
        lines.push('    ' + singleLine(path));
      }
    }
  }
  if (Array.isArray(status.checks)) {
    const failedChecks = status.checks.filter(check => check.status === 'fail');
    const warnChecks = status.checks.filter(check => check.status === 'warn');
    if (failedChecks.length || warnChecks.length) {
      const checkLabels = {
        permissions: '权限异常（可用 room doctor --fix 修复）',
        stale_leases: '存在陈旧进程租约或锁（可用 room doctor --fix 清理）'
      };
      lines.push('');
      for (const check of failedChecks) {
        lines.push('健康检查  ' + (checkLabels[check.name] ?? singleLine(check.name)));
      }
      for (const check of warnChecks) {
        if (check.name === 'host_binaries' && Array.isArray(check.missing) && check.missing.length) {
          lines.push('提示  未在 PATH 中找到：' + check.missing.map(singleLine).join('、'));
        } else if (check.name === 'codex_sandbox' && check.roomHome) {
          lines.push(
            '提示  Codex 沙盒未放行 ' +
              singleLine(check.roomHome) +
              '，建议在 ' +
              singleLine(check.configPath || '~/.codex/config.toml') +
              ' 的 [sandbox_workspace_write].writable_roots 中添加该路径，避免 room reply 触发提权'
          );
        }
      }
    }
  }
  if (ready < hosts.length) {
    lines.push('', hasConflict ? '先核对冲突路径中的文件或链接，再运行 room doctor。' : '修复宿主资源  room doctor --fix');
    lines.push('调整宿主选择  room agents');
  } else if (!hosts.length) lines.push('', '选择宿主  room agents');
  return lines.join('\n');
}
