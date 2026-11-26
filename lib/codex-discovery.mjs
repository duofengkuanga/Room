import { execFileSync } from 'node:child_process';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { codexHistory } from './maintenance.mjs';

function liveHolders(paths) {
  const byPath = new Map(paths.map((p) => [p.path, p]));
  if (!paths.length || process.platform === 'win32') return [];
  const lines = execFileSync('ps', ['-x', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8', timeout: 2500 });
  const table = new Map();
  for (const line of lines.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (match) table.set(match[1], { parent: match[2], name: basename(match[3]) });
  }
  const owned = (pid) => {
    const visited = new Set();
    while (table.has(pid) && !visited.has(pid)) {
      visited.add(pid);
      const row = table.get(pid);
      if (['codex', 'codex-cxs', 'CodexCLI'].includes(row.name)) return true;
      pid = row.parent;
    }
    return false;
  };
  const result = new Map();
  for (let i = 0; i < paths.length; i += 128) {
    let output;
    try {
      output = execFileSync('lsof', ['-nP', '-Fpn', '--', ...paths.slice(i, i + 128).map((p) => p.path)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 3500
      });
    } catch (e) {
      if (e.status !== 1) throw e;
      output = e.stdout ?? '';
    }
    let pid;
    for (const line of String(output).split('\n')) {
      if (line.startsWith('p')) pid = line.slice(1);
      if (!line.startsWith('n') || !owned(pid)) continue;
      const entry = byPath.get(line.slice(1));
      if (entry) result.set(entry.threadId, { ...entry, pid: Number(pid) });
    }
  }
  return [...result.values()];
}

export function liveCodexSessions() {
  const root = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
  const list = codexHistory(Number.MAX_SAFE_INTEGER).map((s) => {
    const date = s.timestamp.slice(0, 10).split('-');
    return { ...s, path: join(root, ...date, 'rollout-' + s.timestamp + '-' + s.threadId + '.jsonl') };
  });
  try {
    return liveHolders(list);
  } catch {
    return [];
  }
}
