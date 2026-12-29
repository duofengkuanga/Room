import { execFile, spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { acquireLock, atomicWriteJson } from '../../lib/fs-store.mjs';
import {
  agyCliHomeDir,
  antigravityTranscriptPath,
  cleanAgyUserContent,
  extractAntigravityTranscriptReply
} from '../../lib/agy-transcript.mjs';
import { isSupportedPlatform, resolveHostBinary } from '../../lib/identity.mjs';
import { singleLine } from '../../lib/terminal-output.mjs';

export { antigravityTranscriptPath, cleanAgyUserContent, extractAntigravityTranscriptReply };

const run = promisify(execFile);
const ENDPOINTS_FILE = 'agy-endpoints.json';
const PROBE_TIMEOUT_MS = 180;
const LSOF_TIMEOUT_MS = 2500;
const SEND_TIMEOUT_MS = 15_000;
const UUID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const AGY_EXECUTABLE_NAMES = new Set(['agy', 'antigravity']);
const AGY_SUBCOMMANDS = new Set([
  'acp', 'agent', 'agents', 'agentapi', 'agentview', 'changelog', 'conversations', 'help',
  'install', 'login', 'logout', 'mcp', 'mic-serve', 'models', 'plugin', 'plugins',
  'remote-control', 'server', 'update', 'usage'
]);

export function neutralizeAgyNote(note) {
  return String(note ?? '').replace(/<(\/?)([A-Z][A-Z0-9_]*)(?=[\s>/]|$)/g, '\u2039$1$2');
}

export function isAgyExecutable(pathOrComm) {
  if (typeof pathOrComm !== 'string' || !pathOrComm) return false;
  return AGY_EXECUTABLE_NAMES.has(basename(pathOrComm).replace(/\.exe$/i, ''));
}

export function isInteractiveAgyProc(proc) {
  if (!proc || !isAgyExecutable(proc.comm)) return false;
  if (!proc.tty || proc.tty === '??' || proc.tty === '?') return false;
  const argv = String(proc.args ?? '').trim().split(/\s+/).slice(1);
  if (argv.length > 0 && AGY_SUBCOMMANDS.has(argv[0])) return false;
  return !argv.some(
    (a) => a === '-p' || a === '--print' || a === '--prompt' || a.startsWith('--print=') || a.startsWith('--prompt=')
  );
}

export function isAcpAgyProc(proc) {
  if (!proc || !isAgyExecutable(proc.comm)) return false;
  const argv = String(proc.args ?? '').trim().split(/\s+/).slice(1);
  return argv[0] === 'acp' && !argv.some((a) => a === '--login' || a === '-h' || a === '--help');
}

function sysEnv() {
  return { PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' };
}

function defaultPsTable() {
  const r = spawnSync('/bin/ps', ['-x', '-o', 'pid=,ppid=,comm='], {
    encoding: 'utf8',
    timeout: LSOF_TIMEOUT_MS,
    env: sysEnv()
  });
  const table = new Map();
  if (r.status !== 0 || !r.stdout) return table;
  for (const line of r.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) table.set(Number(m[1]), { ppid: Number(m[2]), comm: m[3] });
  }
  return table;
}

function defaultProcInfo(pid) {
  const r = spawnSync('/bin/ps', ['-o', 'ppid=,tty=,lstart=,comm=', '-p', String(pid)], {
    encoding: 'utf8',
    timeout: LSOF_TIMEOUT_MS,
    env: sysEnv()
  });
  const a = spawnSync('/bin/ps', ['-o', 'args=', '-p', String(pid)], {
    encoding: 'utf8',
    timeout: LSOF_TIMEOUT_MS,
    env: sysEnv()
  });
  const m = /^\s*(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.+?)\s*$/.exec(r.stdout ?? '');
  if (!m || a.status !== 0) return null;
  return { pid, ppid: Number(m[1]), tty: m[2], start: m[3], comm: m[4], args: (a.stdout ?? '').trim() };
}

function defaultPidListeningOnPort(pid, port) {
  const r = spawnSync('/usr/sbin/lsof', ['-n', '-P', '-a', '-p', String(pid), `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'pn'], {
    encoding: 'utf8',
    timeout: LSOF_TIMEOUT_MS,
    env: sysEnv()
  });
  if (r.error || r.signal) return false;
  const lines = (r.stdout ?? '').split('\n');
  return lines.includes('p' + pid) && lines.some((l) => /^n(?:127\.0\.0\.1|\[::1\]|localhost):\d+$/.test(l) && l.endsWith(':' + port));
}

function defaultPidCwd(pid) {
  const r = spawnSync('/usr/sbin/lsof', ['-n', '-P', '-a', '-p', String(pid), '-d', 'cwd', '-F', 'n'], {
    encoding: 'utf8',
    timeout: LSOF_TIMEOUT_MS,
    env: sysEnv()
  });
  const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('n/'));
  return line ? line.slice(1) : null;
}

function holdersInDir(dir, type, nameRe) {
  const r = spawnSync('/usr/sbin/lsof', ['-n', '-P', '-F', 'pftn', '+d', dir], {
    encoding: 'utf8',
    timeout: LSOF_TIMEOUT_MS,
    env: sysEnv()
  });
  if (r.error || r.signal) return null;
  const out = new Map();
  let pid = null;
  let matchType = false;
  for (const line of (r.stdout ?? '').split('\n')) {
    const tag = line[0];
    if (tag === 'p') {
      const n = Number(line.slice(1));
      pid = Number.isSafeInteger(n) && n > 0 ? n : null;
    } else if (tag === 'f') {
      matchType = false;
    } else if (tag === 't') {
      matchType = line.slice(1) === type;
    } else if (tag === 'n' && pid !== null && matchType) {
      const m = nameRe.exec(basename(line.slice(1)));
      if (!m || !UUID_RE.test(m[1])) continue;
      const id = m[1].toLowerCase();
      const list = out.get(id) ?? [];
      if (!list.includes(pid)) list.push(pid);
      out.set(id, list);
    }
  }
  return out;
}

function nearestAgyAncestor(procOf, ancestors, start = process.ppid) {
  let pid = start;
  for (let depth = 0; depth < 64 && pid > 1; depth++) {
    const entry = ancestors.get(pid);
    if (!entry) return null;
    const name = basename(entry.comm).replace(/\.exe$/i, '');
    if (AGY_EXECUTABLE_NAMES.has(name)) return procOf(pid);
    if (/^(codex|codex-cxs|pi|pi-rpc|hermes|opencode)$/.test(name) || /^grok(?:-\d[^/]*)?$/.test(name)) return null;
    if (entry.ppid === pid) return null;
    pid = entry.ppid;
  }
  return null;
}

export function listLiveAgyWindows(deps = {}) {
  const env = deps.env || process.env;
  if (!isSupportedPlatform()) return [];
  const root = agyCliHomeDir(env);
  const presenceDir = join(root, 'presence');
  const brainDir = join(root, 'brain');
  const table = deps.psTable ? deps.psTable() : defaultPsTable();
  const hasAnyAgy = table.size === 0 || [...table.values()].some((e) => isAgyExecutable(e.comm));
  if (!hasAnyAgy) return [];

  const procOf = (() => {
    const cache = new Map();
    const fn = deps.procInfo || defaultProcInfo;
    return (pid) => {
      if (!cache.has(pid)) cache.set(pid, fn(pid));
      return cache.get(pid);
    };
  })();
  const cwdOf = deps.cwdOf || defaultPidCwd;
  const windows = [];
  const seen = new Set();

  const isDir = (p) => {
    try {
      return lstatSync(p).isDirectory();
    } catch {
      return false;
    }
  };

  if (isDir(presenceDir)) {
    const lockHolders = deps.lockHolders
      ? deps.lockHolders(presenceDir)
      : holdersInDir(presenceDir, 'REG', /^([\da-f-]{36})\.lock$/i);
    for (const [id, pids] of lockHolders ?? []) {
      if (pids.length !== 1) continue;
      const p = procOf(pids[0]);
      if (p && isInteractiveAgyProc(p)) {
        seen.add(id);
        windows.push({ conversationId: id, pid: p.pid, start: p.start, cwd: existingDirectory(cwdOf(p.pid)), acp: false });
      }
    }
  }

  if (isDir(brainDir)) {
    const brainHolders = deps.brainHolders
      ? deps.brainHolders(brainDir)
      : holdersInDir(brainDir, 'DIR', /^([\da-f-]{36})$/i);
    for (const [id, pids] of brainHolders ?? []) {
      if (seen.has(id)) continue;
      const owners = pids.map((pid) => procOf(pid)).filter((p) => p && isAcpAgyProc(p));
      if (owners.length === 1) {
        const p = owners[0];
        seen.add(id);
        windows.push({ conversationId: id, pid: p.pid, start: p.start, cwd: existingDirectory(cwdOf(p.pid)), acp: true });
      }
    }
  }

  return windows;
}

export function parseLoopbackAddress(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const ipv6 = /^\[(::1)\]:(\d{1,5})$/.exec(trimmed);
  if (ipv6) {
    const port = Number(ipv6[2]);
    return port >= 1 && port <= 65535 ? { host: '::1', port, raw: trimmed } : null;
  }
  const v4 = /^(localhost|127\.0\.0\.1):(\d{1,5})$/i.exec(trimmed);
  if (v4) {
    const port = Number(v4[2]);
    return port >= 1 && port <= 65535 ? { host: v4[1].toLowerCase(), port, raw: trimmed } : null;
  }
  return null;
}

export function agyEndpointsPath(home) {
  return join(home, ENDPOINTS_FILE);
}

function readEndpoints(home) {
  const path = agyEndpointsPath(home);
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0) {
      return {};
    }
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

function writeEndpoints(home, map) {
  atomicWriteJson(agyEndpointsPath(home), map, { mode: 0o600, pretty: false });
}

function existingDirectory(dir) {
  if (typeof dir !== 'string' || !isAbsolute(dir) || dir.includes('\0')) return null;
  try {
    return statSync(dir).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

function safeExecutable(candidate) {
  return candidate ? resolveHostBinary('agy', { override: candidate, returnRealpath: true }) : null;
}

function resolveAgyBinary(preferred, env = process.env) {
  return resolveHostBinary('agy', {
    override: env?.ROOM_AGY_BIN || undefined,
    extraPaths: [preferred, env?.ANTIGRAVITY_AGENTAPI_EXE],
    env,
    returnRealpath: true
  });
}

function updateEndpoints(home, env, mutate) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const unlock = acquireLock(agyEndpointsPath(home) + '.lock', env);
  try {
    const endpoints = readEndpoints(home);
    const changed = mutate(endpoints);
    if (changed) writeEndpoints(home, endpoints);
    return changed;
  } finally {
    unlock();
  }
}

export function registerAntigravityEndpoint(session, home, env = process.env, cwd = process.cwd(), deps = {}) {
  if (typeof session !== 'string' || !session.startsWith('antigravity:')) return false;
  const id = session.slice('antigravity:'.length).toLowerCase();
  if (!UUID_RE.test(id)) return false;
  const envId = typeof env?.ANTIGRAVITY_CONVERSATION_ID === 'string' ? env.ANTIGRAVITY_CONVERSATION_ID.trim().toLowerCase() : '';
  if (envId && envId !== id) return false;
  const ls = parseLoopbackAddress(env?.ANTIGRAVITY_LS_ADDRESS);
  const csrfToken = typeof env?.ANTIGRAVITY_CSRF_TOKEN === 'string' ? env.ANTIGRAVITY_CSRF_TOKEN.trim() : '';
  if (!ls || !csrfToken || /[\r\n\0]/.test(csrfToken)) return false;

  let ownerPid = null;
  let ownerStart = null;
  try {
    const ancestors = deps.psTable ? deps.psTable() : defaultPsTable();
    const procOf = deps.procInfo || defaultProcInfo;
    const listener = deps.listener || defaultPidListeningOnPort;
    const host = nearestAgyAncestor(procOf, ancestors, deps.startPid ?? process.ppid);
    if (host && (isInteractiveAgyProc(host) || isAcpAgyProc(host)) && listener(host.pid, ls.port)) {
      ownerPid = host.pid;
      ownerStart = host.start;
    }
  } catch {}

  const key = 'antigravity:' + id;
  const exe = safeExecutable(env?.ANTIGRAVITY_AGENTAPI_EXE);
  const validCwd = existingDirectory(cwd);
  updateEndpoints(home, env, (endpoints) => {
    const prev = endpoints[key];
    const next = {
      lsAddress: ls.raw,
      csrfToken,
      exe: exe || prev?.exe || null,
      cwd: validCwd || prev?.cwd || null,
      pid: ownerPid ?? (prev?.lsAddress === ls.raw ? prev?.pid ?? null : null),
      start: ownerStart ?? (prev?.lsAddress === ls.raw ? prev?.start ?? null : null),
      updatedAt: Date.now()
    };
    if (
      prev &&
      prev.lsAddress === next.lsAddress &&
      prev.csrfToken === next.csrfToken &&
      prev.exe === next.exe &&
      prev.cwd === next.cwd &&
      (prev.pid ?? null) === next.pid &&
      (prev.start ?? null) === next.start
    ) {
      return false;
    }
    endpoints[key] = next;
    return true;
  });
  return true;
}

export function removeAntigravityEndpoint(session, home, env = process.env) {
  if (typeof session !== 'string' || !session.startsWith('antigravity:')) return false;
  const key = 'antigravity:' + session.slice('antigravity:'.length).toLowerCase();
  return updateEndpoints(home, env, (endpoints) => {
    if (!Object.hasOwn(endpoints, key)) return false;
    delete endpoints[key];
    return true;
  });
}

function probeLoopback(lsAddress, timeoutMs = PROBE_TIMEOUT_MS) {
  const parsed = parseLoopbackAddress(lsAddress);
  if (!parsed) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    const socket = createConnection({ host: parsed.host, port: parsed.port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function pruneDeadEndpoint(key, deadLsAddress, home, env) {
  try {
    updateEndpoints(home, env, (current) => {
      if (!Object.hasOwn(current, key)) return false;
      if (deadLsAddress !== null && current[key]?.lsAddress !== deadLsAddress) return false;
      delete current[key];
      return true;
    });
  } catch {}
}

function shouldScanHostPresence(home, env) {
  if (env?.ANTIGRAVITY_CLI_HOME) return true;
  if (!home || typeof home !== 'string') return false;
  const userHome = resolve(env?.HOME || homedir());
  const resolvedHome = resolve(home);
  return resolvedHome === userHome || resolvedHome.startsWith(userHome + '/');
}

export function verifyAntigravityEndpointOwner(id, endpoint, deps = {}) {
  if (!endpoint || typeof endpoint !== 'object') return { ok: false, dead: true, reason: 'missing endpoint' };
  const ls = parseLoopbackAddress(endpoint.lsAddress);
  if (!ls || !endpoint.csrfToken) return { ok: false, dead: true, reason: 'invalid endpoint' };
  if (!Number.isInteger(endpoint.pid) || endpoint.pid <= 1 || typeof endpoint.start !== 'string' || !endpoint.start) {
    // Endpoint registered without PID binding (e.g. remote/synthetic registration); rely on loopback probe.
    return { ok: true };
  }
  const procOf = deps.procInfo || defaultProcInfo;
  const listener = deps.listener || defaultPidListeningOnPort;
  const proc = procOf(endpoint.pid);
  if (!proc || proc.start !== endpoint.start || !(isInteractiveAgyProc(proc) || isAcpAgyProc(proc))) {
    return { ok: false, dead: true, reason: 'Antigravity interactive window exited or changed.' };
  }
  if (!listener(endpoint.pid, ls.port)) {
    return { ok: false, dead: true, reason: 'Antigravity local server is no longer listening on its registered port.' };
  }
  return { ok: true };
}

export async function discoverAntigravitySessions({ home, env = process.env, deps = {} } = {}) {
  if (!home) return [];
  const snapshot = readEndpoints(home);
  const entries = Object.entries(snapshot);

  const stale = new Map();
  const probeCache = new Map();
  const probeCached = (lsAddress) => {
    if (!probeCache.has(lsAddress)) probeCache.set(lsAddress, probeLoopback(lsAddress));
    return probeCache.get(lsAddress);
  };
  const probed = await Promise.all(
    entries.map(async ([key, entry]) => {
      if (!key.startsWith('antigravity:')) return null;
      const id = key.slice('antigravity:'.length).toLowerCase();
      const hasToken = typeof entry?.csrfToken === 'string' && entry.csrfToken.trim() !== '';
      if (!UUID_RE.test(id) || !entry || typeof entry !== 'object' || !hasToken) {
        stale.set(key, null);
        return null;
      }
      const ownerCheck = verifyAntigravityEndpointOwner(id, entry, deps);
      if (!ownerCheck.ok) {
        stale.set(key, entry.lsAddress);
        return null;
      }
      const ok = await probeCached(entry.lsAddress);
      if (!ok) {
        stale.set(key, entry.lsAddress);
        return null;
      }
      return {
        host: 'antigravity',
        id,
        status: 'available',
        cwd: existingDirectory(entry.cwd)
      };
    })
  );
  if (stale.size) {
    try {
      updateEndpoints(home, env, (current) => {
        let changed = false;
        for (const [key, deadAddr] of stale) {
          if (!Object.hasOwn(current, key)) continue;
          // Only prune if a live window did not re-register a newer address during probing.
          if (deadAddr === null || current[key]?.lsAddress === deadAddr) {
            delete current[key];
            changed = true;
          }
        }
        return changed;
      });
    } catch {}
  }

  const results = probed.filter(Boolean);
  const seen = new Set(results.map((r) => r.id));

  if (shouldScanHostPresence(home, env)) {
    try {
      for (const win of listLiveAgyWindows({ env, ...deps })) {
        if (seen.has(win.conversationId)) continue;
        seen.add(win.conversationId);
        results.push({
          host: 'antigravity',
          id: win.conversationId,
          status: 'registered',
          cwd: win.cwd
        });
      }
    } catch {}
  }
  return results;
}

function parseAgentApiJson(stdout) {
  const raw = String(stdout ?? '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function isConnectionRefusedError(text) {
  return /connection refused|ECONNREFUSED|error while dialing|connect: operation not permitted/i.test(String(text ?? ''));
}

export async function deliverAntigravity(message, options = {}) {
  if (!message?.recipient?.startsWith('antigravity:')) {
    throw new Error('Invalid Antigravity session address.');
  }
  const id = message.recipient.slice('antigravity:'.length).toLowerCase();
  if (!UUID_RE.test(id)) {
    return { delivery: 'unavailable', detail: 'Invalid Antigravity conversation UUID.' };
  }
  const home = options.home;
  const env = options.env || process.env;
  if (!home) {
    return { delivery: 'parked', detail: 'Antigravity endpoint store unavailable.' };
  }

  const key = 'antigravity:' + id;
  const endpoints = readEndpoints(home);
  const endpoint = endpoints[key];
  if (!endpoint || !parseLoopbackAddress(endpoint.lsAddress) || !endpoint.csrfToken) {
    return { delivery: 'parked', detail: 'Antigravity interactive window is offline or not registered.' };
  }

  const ownerCheck = verifyAntigravityEndpointOwner(id, endpoint, options.deps || {});
  if (!ownerCheck.ok) {
    if (ownerCheck.dead) pruneDeadEndpoint(key, endpoint.lsAddress, home, env);
    return { delivery: 'unavailable', detail: ownerCheck.reason || 'Antigravity interactive window is offline.' };
  }

  const bin = resolveAgyBinary(endpoint.exe, env);
  if (!bin) {
    return { delivery: 'unavailable', detail: 'Local agy executable is unavailable.' };
  }

  const title = message.reply_to
    ? `Room reply from ${singleLine(message.sender)}`
    : `Room message from ${singleLine(message.sender)}`;
  const { envelope } = await import('../../lib/delivery.mjs');
  const text = neutralizeAgyNote(envelope(message));
  const childEnv = {
    PATH: env.PATH || '',
    HOME: env.HOME || '',
    ANTIGRAVITY_LS_ADDRESS: endpoint.lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: endpoint.csrfToken
  };

  try {
    const { stdout, stderr } = await run(bin, ['agentapi', 'send-message', '--title', title, id, text], {
      env: childEnv,
      timeout: SEND_TIMEOUT_MS,
      maxBuffer: 256 * 1024
    });
    const parsed = parseAgentApiJson(stdout);
    if (parsed?.error) {
      if (isConnectionRefusedError(parsed.error)) {
        pruneDeadEndpoint(key, endpoint.lsAddress, home, env);
        return { delivery: 'unavailable', detail: 'Antigravity interactive window is offline.' };
      }
      return { delivery: 'unavailable', detail: singleLine(String(parsed.error)).slice(0, 200) };
    }
    const echoedRecipient = parsed?.response?.sendMessage?.recipientId;
    if (typeof echoedRecipient === 'string' && echoedRecipient.toLowerCase() !== id) {
      return { delivery: 'unknown', detail: 'Antigravity agentapi echoed unexpected recipient; do not resend.' };
    }
    if (parsed?.response?.sendMessage || stdout.trim() === '') {
      return { delivery: 'submitted', detail: 'Delivered to live Antigravity window via agentapi.' };
    }
    return { delivery: 'unknown', detail: singleLine(stderr || 'Antigravity agentapi outcome unknown; do not resend.').slice(0, 200) };
  } catch (error) {
    const combined = [error?.stdout, error?.stderr, error?.message].filter(Boolean).join(' ');
    if (error?.code === 'ENOENT' || error?.code === 'EACCES') {
      return { delivery: 'unavailable', detail: 'agy CLI could not start.' };
    }
    if (isConnectionRefusedError(combined)) {
      pruneDeadEndpoint(key, endpoint.lsAddress, home, env);
      return { delivery: 'unavailable', detail: 'Antigravity interactive window is offline.' };
    }
    return { delivery: 'unknown', detail: 'Antigravity agentapi outcome unknown; do not resend.' };
  }
}

async function postConversationService(endpoint, method, body, timeoutMs = 5000) {
  const url = `http://${endpoint.lsAddress}/product.v1.ConversationService/${method}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': endpoint.csrfToken
    },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}: ${singleLine(text).slice(0, 160)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Antigravity ConversationService 返回了无效 JSON');
  }
}

export async function createAntigravityConversation({ home, env = process.env, preferredAddress = null, cwd = null } = {}) {
  if (!home) return { ok: false, reason: 'offline', error: 'Room home unavailable.' };
  const snapshot = readEndpoints(home);
  const candidates = [];
  const preferredKey =
    typeof preferredAddress === 'string' && preferredAddress.startsWith('antigravity:')
      ? preferredAddress.toLowerCase()
      : null;
  for (const [key, entry] of Object.entries(snapshot)) {
    if (!key.startsWith('antigravity:') || !entry || typeof entry !== 'object') continue;
    if (!parseLoopbackAddress(entry.lsAddress) || !entry.csrfToken) continue;
    candidates.push({ key, entry, preferred: key === preferredKey });
  }
  candidates.sort((a, b) => Number(b.preferred) - Number(a.preferred) || (b.entry.updatedAt || 0) - (a.entry.updatedAt || 0));

  let chosen = null;
  const probedAddrs = new Map();
  for (const item of candidates) {
    const ls = item.entry.lsAddress;
    if (!probedAddrs.has(ls)) probedAddrs.set(ls, await probeLoopback(ls));
    if (probedAddrs.get(ls)) {
      chosen = item;
      break;
    }
  }
  if (!chosen) {
    return { ok: false, reason: 'offline', error: '未检测到在线的 Antigravity 服务窗口' };
  }

  const createBody = {};
  if (preferredKey && chosen.key === preferredKey) {
    const oldId = preferredKey.slice('antigravity:'.length);
    if (UUID_RE.test(oldId)) {
      try {
        const meta = await postConversationService(chosen.entry, 'GetConversation', { conversationId: oldId }, 2500);
        const projectId = meta?.metadata?.projectId;
        const environmentId = meta?.metadata?.environmentId;
        if (typeof projectId === 'string' && projectId) {
          createBody.projectId = projectId;
          if (typeof environmentId === 'string' && environmentId) {
            createBody.environmentId = environmentId;
          }
        }
      } catch {}
    }
  }

  let created;
  try {
    created = await postConversationService(chosen.entry, 'CreateConversation', createBody, 5000);
  } catch (error) {
    return { ok: false, reason: 'error', error: singleLine(error?.message || String(error)) };
  }
  const rawId = String(created?.conversation?.id || created?.id || '').trim().toLowerCase();
  if (!UUID_RE.test(rawId)) {
    return { ok: false, reason: 'error', error: 'Antigravity 未返回有效的新会话 ID' };
  }

  const address = 'antigravity:' + rawId;
  const resolvedCwd = existingDirectory(cwd) || existingDirectory(chosen.entry.cwd) || null;
  try {
    updateEndpoints(home, env, (endpoints) => {
      endpoints[address] = {
        lsAddress: chosen.entry.lsAddress,
        csrfToken: chosen.entry.csrfToken,
        exe: chosen.entry.exe || null,
        cwd: resolvedCwd,
        updatedAt: Date.now()
      };
      return true;
    });
  } catch {}

  return { ok: true, conversationId: rawId, address, cwd: resolvedCwd, mode: 'live' };
}

function readTailSafe(filePath, maxBytes) {
  let fd;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid() || st.size <= 0) return null;
    const readSize = Math.min(st.size, maxBytes);
    const start = st.size - readSize;
    const buf = Buffer.allocUnsafe(readSize);
    let offset = 0;
    while (offset < readSize) {
      const n = readSync(fd, buf, offset, readSize - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    const text = buf.toString('utf8', 0, offset);
    if (start > 0) {
      const nl = text.indexOf('\n');
      return nl >= 0 ? text.slice(nl + 1) : text;
    }
    return text;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseGlogTimestampMs(mm, dd, hh, min, sec, fallbackMs, filenameYear) {
  const month = Number(mm) - 1;
  const day = Number(dd);
  const hour = Number(hh);
  const minute = Number(min);
  const second = Number(sec);
  const refYear = Number.isFinite(filenameYear) ? filenameYear : new Date(fallbackMs).getFullYear();
  let candidate = new Date(refYear, month, day, hour, minute, second).getTime();
  // Handle Dec 31 -> Jan 1 rollover when log started before midnight on Dec 31.
  if (candidate < fallbackMs - 180 * 86_400_000) {
    candidate = new Date(refYear + 1, month, day, hour, minute, second).getTime();
  } else if (candidate > fallbackMs + 180 * 86_400_000) {
    candidate = new Date(refYear - 1, month, day, hour, minute, second).getTime();
  }
  return Number.isFinite(candidate) ? candidate : null;
}

const LOG_UUID_RE = /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/gi;

function findRecentAntigravityExecutorError(sinceMs, env = process.env, nowMs = Date.now(), conversationId = null) {
  const logDir = join(agyCliHomeDir(env), 'log');
  let entries;
  try {
    entries = readdirSync(logDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^cli-\d{8}_\d{6}\.log$/.test(entry.name)) continue;
    const fullPath = join(logDir, entry.name);
    try {
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink() || !st.isFile() || st.uid !== process.getuid()) continue;
      if (st.mtimeMs < sinceMs - 5000) continue;
      const year = Number(entry.name.slice(4, 8));
      files.push({ fullPath, mtimeMs: st.mtimeMs, year });
    } catch {}
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const normConv = typeof conversationId === 'string' && UUID_RE.test(conversationId) ? conversationId.toLowerCase() : null;
  const lineRe = /^E(\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})\.\d+\s+\d+\s+[^\]]+\]\s+agent executor error:\s*(.+)$/;
  let exactMatch = null;
  let unattributed = null;
  for (const file of files.slice(0, 3)) {
    const tail = readTailSafe(file.fullPath, 64 * 1024);
    if (!tail) continue;
    const lines = tail.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i].trim();
      const match = lineRe.exec(trimmed);
      if (!match) continue;
      const ts = parseGlogTimestampMs(match[1], match[2], match[3], match[4], match[5], file.mtimeMs, file.year);
      if (ts === null || ts < sinceMs - 1500 || ts > nowMs + 5000) continue;
      const uuids = (trimmed.match(LOG_UUID_RE) || []).map((u) => u.toLowerCase());
      if (normConv && uuids.length > 0) {
        if (uuids.includes(normConv)) {
          if (!exactMatch || ts > exactMatch.timestamp) exactMatch = { error: match[6].trim(), timestamp: ts };
          break;
        }
        // Explicitly belongs to a different conversation; skip.
        continue;
      }
      if (!unattributed || ts > unattributed.timestamp) {
        unattributed = { error: match[6].trim(), timestamp: ts };
      }
      break;
    }
  }
  return exactMatch || unattributed;
}

function inspectAntigravityTranscriptDemand(conversationId, demandId, env = process.env) {
  const id = String(conversationId ?? '').trim().toLowerCase();
  const needle = String(demandId ?? '').trim();
  if (!UUID_RE.test(id) || !needle) return { found: false, hasModelStepAfter: false };
  const transcriptPath = join(agyCliHomeDir(env), 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
  const tail = readTailSafe(transcriptPath, 256 * 1024);
  if (!tail) return { found: false, hasModelStepAfter: false };

  const lines = tail.split('\n');
  let anchor = -1;
  const parsed = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const obj = JSON.parse(trimmed);
      const idx = parsed.length;
      parsed.push(obj);
      if (obj?.source !== 'MODEL' && typeof obj.content === 'string' && obj.content.includes(needle)) {
        anchor = idx;
      }
    } catch {}
  }
  if (anchor < 0) return { found: false, hasModelStepAfter: false };
  for (let i = anchor + 1; i < parsed.length; i++) {
    if (parsed[i]?.source === 'MODEL') {
      return { found: true, hasModelStepAfter: true };
    }
  }
  return { found: true, hasModelStepAfter: false };
}

async function getAntigravityConversationState(address, { home, timeoutMs = 1500 } = {}) {
  if (!home || typeof address !== 'string' || !address.startsWith('antigravity:')) return null;
  const id = address.slice('antigravity:'.length).toLowerCase();
  if (!UUID_RE.test(id)) return null;
  const endpoints = readEndpoints(home);
  const endpoint = endpoints['antigravity:' + id];
  if (!endpoint || !parseLoopbackAddress(endpoint.lsAddress) || !endpoint.csrfToken) return null;
  try {
    const conv = await postConversationService(endpoint, 'GetConversation', { conversationId: id }, timeoutMs);
    const runState = typeof conv?.state?.runState === 'string' ? conv.state.runState : null;
    const updateTime = typeof conv?.state?.updateTime === 'string' ? Date.parse(conv.state.updateTime) : null;
    return {
      id,
      runState,
      updateTime: Number.isFinite(updateTime) ? updateTime : null
    };
  } catch {
    return null;
  }
}

export async function inspectAntigravityTurnOutcome(address, demand, { home, env = process.env, now = Date.now(), graceMs = 5000 } = {}) {
  if (!demand?.id || !Number.isFinite(demand.at)) return null;
  if (now - demand.at < graceMs) return null;
  const convState = await getAntigravityConversationState(address, { home });
  if (!convState || convState.runState !== 'RUN_STATE_IDLE') return null;
  if (convState.updateTime !== null && now - convState.updateTime < 1500) return null;

  const transcript = inspectAntigravityTranscriptDemand(convState.id, demand.id, env);
  if (transcript.found && transcript.hasModelStepAfter) {
    // The model already produced steps after this demand; do not attribute an unrelated global executor error.
    return null;
  }

  const recentError = findRecentAntigravityExecutorError(demand.at, env, now, convState.id);
  if (recentError?.error) {
    return { status: 'error', error: recentError.error, completedAt: recentError.timestamp };
  }

  if (transcript.found && !transcript.hasModelStepAfter && now - demand.at >= Math.max(graceMs, 8000)) {
    return {
      status: 'error',
      error: '会话已回到空闲状态且未产出回复（可能遇到额度耗尽、接口报错或被取消）',
      completedAt: convState.updateTime || now
    };
  }
  return null;
}
