import { execFileSync } from 'node:child_process';
import { closeSync, openSync, readSync } from 'node:fs';
import { installSkills, parseAgentSelection, selectedAgents, skillAgents } from './maintenance.mjs';

export const agentLabels = Object.freeze({ codex: 'Codex', agy: 'Antigravity CLI', pi: 'Pi', opencode: 'OpenCode' });
const csv = agents => agents.join(',') || 'none';

function readChoice(tty) {
  // The foreground terminal's line discipline handles editing. Read one line per menu action.
  const byte = Buffer.alloc(1);
  let line = '';
  while (readSync(tty, byte, 0, 1) !== 0) {
    if (byte[0] === 10 || byte[0] === 13) return line.trim();
    if (line.length >= 256) throw new Error('宿主选择过长。');
    line += String.fromCharCode(byte[0]);
  }
  return null;
}

function choose(current) {
  const tty = openSync('/dev/tty', 'r');
  try {
    for (;;) {
      const rows = skillAgents.map((id, i) => `  [${current.includes(id) ? 'x' : ' '}] ${i + 1}  ${agentLabels[id]} (${id})`);
      process.stderr.write(['Room 宿主选择', ...rows, '',
        '输入编号并回车可切换勾选，再按回车应用。', '也可输入完整名单（如 codex,agy）、none 清空或 q 取消。', ''].join('\n'));
      process.stderr.write(`选择 [${csv(current)}] > `);
      const answer = readChoice(tty);
      if (answer === null || answer === 'q') return null;
      if (!answer) return csv(current);
      const toggle = skillAgents.find((_, i) => String(i + 1) === answer);
      if (toggle) {
        current = skillAgents.filter(id => id === toggle ? !current.includes(id) : current.includes(id));
        continue;
      }
      try { return csv(parseAgentSelection(answer)); }
      catch { process.stderr.write('无效选择。请使用上面列出的宿主 ID，每项只填一次。\n'); }
    }
  } catch (error) {
    if (error.code === 'EINTR') return null;
    throw error;
  } finally {
    closeSync(tty);
  }
}

function foregroundTerminal() {
  if (!process.stdin.isTTY || !process.stderr.isTTY || process.env.CI) return false;
  try {
    return execFileSync('/bin/ps', ['-o', 'stat=', '-p', String(process.pid)], {encoding:'utf8', timeout:1000}).includes('+');
  } catch { return false; }
}

export function agentsCommand(options) {
  if (options.json && options.csv) throw new Error('Choose either --json or --csv.');
  if (options.pick && (options.json || options.csv || options.set !== undefined))
    throw new Error('--pick only returns the interactive selection.');
  const interactive = !options.json && !options.csv && options.set === undefined &&
    (options.pick || process.stdout.isTTY) && foregroundTerminal();
  if (options.pick && !interactive) throw new Error('--pick requires a foreground terminal.');
  let selection = options.set;
  if (interactive) {
    selection = choose(selectedAgents());
    if (selection === null) {
      process.stderr.write('已取消。\n');
      if (options.pick) process.exitCode = 1;
      return;
    }
    if (options.pick) { console.log(selection); return; }
  }
  if (selection !== undefined) installSkills(selection);
  const agents = selectedAgents();
  if (options.csv) console.log(csv(agents));
  else if (options.json || (!options.human && !process.stdout.isTTY)) console.log(JSON.stringify({ agents }));
  else console.log('已选宿主  ' + (agents.map(id => agentLabels[id]).join('、') || '无'));
}
