import { execFile } from 'node:child_process';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { acquireLock, atomicWriteJson } from '../../lib/fs-store.mjs';
import { resolveHostBinary } from '../../lib/identity.mjs';
import { singleLine } from '../../lib/terminal-output.mjs';

const run = promisify(execFile);
const ENDPOINTS_FILE = 'agy-endpoints.json';
const PROBE_TIMEOUT_MS = 180;
const SEND_TIMEOUT_MS = 15_000;
const UUID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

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

export function resolveAgyBinary(preferred, env = process.env) {
  return resolveHostBinary('agy', {
    override: env?.ROOM_AGY_BIN || undefined,
    extraPaths: [preferred, env?.ANTIGRAVITY_AGENTAPI_EXE],
    env,
    returnRealpath: true
  });
}

function updateEndpoints(home, env, mutate) {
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

export function registerAntigravityEndpoint(session, home, env = process.env, cwd = process.cwd()) {
  if (typeof session !== 'string' || !session.startsWith('antigravity:')) return false;
  const id = session.slice('antigravity:'.length).toLowerCase();
  if (!UUID_RE.test(id)) return false;
  const envId = typeof env?.ANTIGRAVITY_CONVERSATION_ID === 'string' ? env.ANTIGRAVITY_CONVERSATION_ID.trim().toLowerCase() : '';
  if (envId && envId !== id) return false;
  const ls = parseLoopbackAddress(env?.ANTIGRAVITY_LS_ADDRESS);
  const csrfToken = typeof env?.ANTIGRAVITY_CSRF_TOKEN === 'string' ? env.ANTIGRAVITY_CSRF_TOKEN.trim() : '';
  if (!ls || !csrfToken || /[\r\n\0]/.test(csrfToken)) return false;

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
      updatedAt: Date.now()
    };
    if (
      prev &&
      prev.lsAddress === next.lsAddress &&
      prev.csrfToken === next.csrfToken &&
      prev.exe === next.exe &&
      prev.cwd === next.cwd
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

export async function discoverAntigravitySessions({ home, env = process.env } = {}) {
  if (!home) return [];
  const snapshot = readEndpoints(home);
  const entries = Object.entries(snapshot);
  if (!entries.length) return [];

  const stale = new Map();
  const probed = await Promise.all(
    entries.map(async ([key, entry]) => {
      if (!key.startsWith('antigravity:')) return null;
      const id = key.slice('antigravity:'.length).toLowerCase();
      if (!UUID_RE.test(id) || !entry || typeof entry !== 'object') {
        stale.set(key, null);
        return null;
      }
      const ok = await probeLoopback(entry.lsAddress);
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
  return probed.filter(Boolean);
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

  const bin = resolveAgyBinary(endpoint.exe, env);
  if (!bin) {
    return { delivery: 'unavailable', detail: 'Local agy executable is unavailable.' };
  }

  const title = message.reply_to
    ? `Room reply from ${singleLine(message.sender)}`
    : `Room message from ${singleLine(message.sender)}`;
  const { envelope } = await import('../../lib/delivery.mjs');
  const text = envelope(message);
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
        removeAntigravityEndpoint(key, home);
        return { delivery: 'unavailable', detail: 'Antigravity interactive window is offline.' };
      }
      return { delivery: 'unavailable', detail: singleLine(String(parsed.error)).slice(0, 200) };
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
      removeAntigravityEndpoint(key, home);
      return { delivery: 'unavailable', detail: 'Antigravity interactive window is offline.' };
    }
    const parsed = parseAgentApiJson(error?.stdout);
    if (parsed?.error && isConnectionRefusedError(parsed.error)) {
      removeAntigravityEndpoint(key, home);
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
  for (const item of candidates) {
    if (await probeLoopback(item.entry.lsAddress)) {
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
