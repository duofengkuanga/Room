import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { homedir } from 'node:os';
import { readCodexRolloutCwd } from './codex-rollout.mjs';
import { codexRollout } from './maintenance.mjs';
import { isSupportedPlatform } from './identity.mjs';

function liveHolders(root) {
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
  const pids = [...table.keys()].filter(owned);
  const result = new Map();
  // Inspect active holders instead of enumerating every archived transcript.
  for (let i = 0; i < pids.length; i += 32) {
    const batch = pids.slice(i, i + 32);
    let output;
    try {
      output = execFileSync('lsof', ['-nP', '-F0pn', '-p', batch.join(',')], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 3500,
        maxBuffer: 16 * 1024 * 1024
      });
    } catch (e) {
      if (e.status !== 1) throw e;
      output = e.stdout ?? '';
    }
    let pid;
    for (const field of String(output).split('\0')) {
      const line = field.replace(/^\n/, '');
      if (line.startsWith('p')) pid = line.slice(1);
      if (!line.startsWith('n' + root + sep) || !batch.includes(pid)) continue;
      const path = line.slice(1);
      const name = basename(path);
      const entry = codexRollout(name);
      if (!entry || !/^\d{4}-\d{2}-\d{2}/.test(entry.timestamp) ||
          path !== join(root, ...entry.timestamp.slice(0, 10).split('-'), name)) continue;
      try {
        if (!lstatSync(path).isFile() || realpathSync(path) !== path) continue;
      } catch (error) {
        if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) continue;
        throw error;
      }
      result.set(entry.threadId, { ...entry, path, pid: Number(pid), cwd: readCodexRolloutCwd(path, entry.threadId) });
    }
  }
  return [...result.values()];
}

export function liveCodexSessions() {
  if (!isSupportedPlatform()) return [];
  try {
    const root = realpathSync(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions'));
    return liveHolders(root);
  } catch {
    return [];
  }
}
