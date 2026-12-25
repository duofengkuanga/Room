import { spawnSync } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join } from 'node:path';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const hostId = /^[a-z0-9][a-z0-9._-]*$/i;
const excluded = 'Room excludes Claude Code, including forwarded sessions.';
let checkedParent;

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

export function isSupportedPlatform() {
  return process.platform === 'darwin' && process.arch === 'arm64';
}

// Some terminal hosts pass their environment to child agents and adapter processes.
export function assertAllowedRuntime(env = process.env) {
  if (!isSupportedPlatform()) throw new Error('Room requires an Apple Silicon Mac and a native arm64 runtime.');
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
  if (checkedParent === process.ppid) return;
  let pid = process.ppid;
  const seen = new Set();
  while (pid > 1 && !seen.has(pid)) {
    seen.add(pid);
    const result = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'ppid=,comm='], { encoding: 'utf8', timeout: 1000 });
    const parent = result.stdout?.trim().match(/^(\d+)\s+(.+)$/);
    if (!parent) return;
    assertAllowedExecutable(parent[2]);
    pid = Number(parent[1]);
  }
  checkedParent = process.ppid;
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
  if (host === 'grok' && !uuid.test(id)) throw new Error('Grok requires the full session UUID.');
  if (host === 'lan') {
    const split = id.lastIndexOf('@');
    if (split < 1 || /^lan:/i.test(id.slice(0,split)) || !/^[a-z2-7]{52}$/.test(id.slice(split+1))) {
      throw new Error('Invalid paired Room address.');
    }
    const origin = address(id.slice(0,split));
    if (origin.startsWith('lan:')) throw new Error('Nested remote relays are unsupported.');
  }
  return host + ':' + (host === 'codex' || host === 'grok' ? id.toLowerCase() : id);
}

export function ownedAddress(value, env = process.env) {
  const session = address(value);
  if (session.startsWith('codex:') && (!uuid.test(env.CODEX_THREAD_ID || '') ||
      session !== 'codex:' + env.CODEX_THREAD_ID.toLowerCase())) {
    throw new Error('Register a Codex address from its own thread.');
  }
  if (session.startsWith('grok:') && session.slice(5).toLowerCase() !== env.GROK_SESSION_ID?.toLowerCase()) {
    throw new Error('Register a Grok address from its own session.');
  }
  if (session.startsWith('antigravity:') && (!uuid.test(env.ANTIGRAVITY_CONVERSATION_ID || '') ||
      session.slice('antigravity:'.length).toLowerCase() !== env.ANTIGRAVITY_CONVERSATION_ID.toLowerCase())) {
    throw new Error('Register an Antigravity address from its own conversation.');
  }
  return session;
}

export const DESKTOP_CODEX_CLI = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

export function isStandaloneRuntime(env = process.env) {
  return Boolean(process.versions.bun && env?.ROOM_STANDALONE === '1') &&
    basename(process.execPath).toLowerCase() !== 'bun';
}

export function resolveHostBinary(name, { override, extraPaths = [], env = process.env, returnRealpath = false, exactName = true } = {}) {
  const expected = name.toLowerCase();
  const candidates = override
    ? [override]
    : [...extraPaths.filter(Boolean), ...(env?.PATH || '').split(delimiter).filter(isAbsolute).map(dir => join(dir, name))];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !isAbsolute(candidate)) continue;
    if (exactName && basename(candidate).toLowerCase() !== expected) continue;
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      const resolved = realpathSync(candidate);
      assertAllowedExecutable(resolved);
      return returnRealpath ? resolved : candidate;
    } catch { continue; }
  }
  return null;
}

export const HOST_SESSION_ENV_KEYS = Object.freeze([
  'ROOM_SESSION',
  'ROOM_VIA',
  'CODEX_THREAD_ID',
  'PI_SESSION_ID',
  'GROK_SESSION_ID',
  'HERMES_SESSION_ID',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_AGENTAPI_EXE',
  'CMUX_SURFACE_ID',
  'CMUX_WORKSPACE_ID'
]);

export function stripHostSessionEnv(env = process.env, extra = {}) {
  const cleaned = { ...env };
  for (const key of HOST_SESSION_ENV_KEYS) delete cleaned[key];
  return { ...cleaned, ...extra };
}

export function currentSession(env = process.env) {
  if (env.ROOM_SESSION) return env.ROOM_SESSION;
  const candidates = [
    ['codex', env.CODEX_THREAD_ID], ['pi', env.PI_SESSION_ID],
    ['grok', env.GROK_SESSION_ID], ['hermes', env.HERMES_SESSION_ID],
    ['antigravity', env.ANTIGRAVITY_CONVERSATION_ID],
  ].filter(([,id])=>id);
  if (candidates.length > 1) throw new Error('Multiple host identities are present. Set ROOM_SESSION to this session.');
  return candidates.length ? address(candidates[0].join(':')) : null;
}
