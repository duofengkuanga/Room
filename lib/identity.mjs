import { spawnSync } from 'node:child_process';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const hostId = /^[a-z0-9][a-z0-9._-]*$/i;
const excluded = 'Room excludes Claude Code, including forwarded sessions.';

export function assertAllowedHost(host) {
  const name = host.normalize('NFKC').toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '').replace(/[^a-z0-9]/g, '');
  if (['claude', 'claudecode', 'anthropicclaudecode', 'anthropicaiclaudecode'].includes(name)) {
    throw new Error(excluded);
  }
}

export function assertAllowedExecutable(executable) {
  const path = executable.replaceAll('\\', '/');
  assertAllowedHost(path.slice(path.lastIndexOf('/') + 1));
  if (/\/(?:claude-code|Claude Code\.app|claude\/versions)\//i.test(path)) throw new Error(excluded);
}

// Some terminal hosts pass their environment to child agents and adapter processes.
export function assertAllowedRuntime(env = process.env) {
  if ([env.CLAUDECODE, env.CLAUDE_CODE_ENTRYPOINT, env.CLAUDE_CODE_SESSION_ID].some(Boolean)) {
    throw new Error(excluded);
  }
  if (env.ROOM_SESSION) assertAllowedHost(env.ROOM_SESSION.split(':', 1)[0]);
  if (env.ROOM_VIA) {
    for (const part of env.ROOM_VIA.split(',')) {
      const host = part.trim();
      assertAllowedHost(host);
      if (!hostId.test(host)) throw new Error('ROOM_VIA expects comma-separated host names.');
    }
  }
  if (process.platform === 'win32') return;

  let pid = process.ppid;
  const seen = new Set();
  while (pid > 1 && !seen.has(pid)) {
    seen.add(pid);
    const result = spawnSync('ps', ['-p', String(pid), '-o', 'ppid=,comm='], { encoding: 'utf8', timeout: 1000 });
    const parent = result.stdout?.trim().match(/^(\d+)\s+(.+)$/);
    if (!parent) break;
    assertAllowedExecutable(parent[2]);
    pid = Number(parent[1]);
  }
}

export function address(value) {
  const split = typeof value === 'string' ? value.indexOf(':') : -1;
  if (split < 1) throw new Error('Expected a session address in host:session-id form.');
  const host = value.slice(0, split).toLowerCase();
  const id = value.slice(split + 1);
  assertAllowedHost(host);
  if (!hostId.test(host) || !id.trim() || id !== id.trim() ||
      /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(id)) {
    throw new Error('Invalid session address.');
  }
  if (host === 'codex' && !uuid.test(id)) throw new Error('Codex requires the full thread UUID.');
  return host + ':' + (host === 'codex' ? id.toLowerCase() : id);
}

export function ownedAddress(value, env = process.env) {
  const session = address(value);
  if (session.startsWith('codex:') && (!uuid.test(env.CODEX_THREAD_ID || '') ||
      session !== 'codex:' + env.CODEX_THREAD_ID.toLowerCase())) {
    throw new Error('Register a Codex address from its own thread.');
  }
  return session;
}

export function currentSession(env = process.env) {
  return env.ROOM_SESSION || (env.CODEX_THREAD_ID ? 'codex:' + env.CODEX_THREAD_ID : null);
}
