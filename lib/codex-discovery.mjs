import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { readCodexRolloutCwd } from './codex-rollout.mjs';
import { codexRollout } from './maintenance.mjs';
import { isSupportedPlatform } from './identity.mjs';

const UUID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const MAX_DAEMON_THREAD_READS = 32;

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

function trustedCodexDaemonSocket(rawPath) {
  if (typeof rawPath !== 'string' || !isAbsolute(rawPath)) return null;
  try {
    let real = rawPath;
    for (let hop = 0; lstatSync(real).isSymbolicLink(); hop++) {
      if (hop >= 8) return null;
      const target = readlinkSync(real);
      real = isAbsolute(target) ? target : resolve(dirname(real), target);
    }
    const sock = lstatSync(real);
    const parent = statSync(dirname(real));
    if (!sock.isSocket() || sock.uid !== process.getuid() || (sock.mode & 0o077)) return null;
    if (parent.uid !== process.getuid() || (parent.mode & 0o022)) return null;
    return real;
  } catch {
    return null;
  }
}

function openUnixWebSocket(socketPath) {
  if (process.versions.bun) return new WebSocket('ws+unix://' + socketPath + ':/');
  return new WebSocket('ws://room.invalid/', {
    dispatcher: {
      dispatch({ headers }, handler) {
        const req = request({ socketPath, headers: { ...headers, connection: 'Upgrade', upgrade: 'websocket' } });
        handler.onConnect(() => req.destroy());
        req.on('upgrade', (res, stream, head) => {
          if (head.length) stream.unshift(head);
          handler.onUpgrade(res.statusCode, res.rawHeaders.map((value) => Buffer.from(value)), stream);
        });
        req.on('response', (res) => {
          res.destroy();
          handler.onError(new Error('Codex daemon refused upgrade.'));
        });
        req.on('error', (error) => handler.onError(error));
        req.end();
        return true;
      }
    }
  });
}

function readCodexDaemonPid(codexHome) {
  try {
    const parsed = JSON.parse(readFileSync(join(codexHome, 'app-server-daemon', 'daemon.pid'), 'utf8'));
    const pid = parsed?.pid;
    if (!Number.isInteger(pid) || pid <= 1) return null;
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

// Read-only probe against Codex app-server daemon to discover loaded threads before their first rollout exists.
export function queryCodexDaemonLoadedThreads(env = process.env, timeoutMs = 1500) {
  if (!isSupportedPlatform()) return Promise.resolve([]);
  const codexHome = env?.CODEX_HOME || join(env?.HOME || homedir(), '.codex');
  const rawSock = env?.ROOM_CODEX_DAEMON_SOCK || join(codexHome, 'app-server-control', 'app-server-control.sock');
  const socketPath = trustedCodexDaemonSocket(rawSock);
  if (!socketPath) return Promise.resolve([]);
  const daemonPid = readCodexDaemonPid(codexHome);

  return new Promise((resolveDone) => {
    let socket;
    let done = false;
    let id = 0;
    let pending = null;
    let queue = [];
    const found = [];
    let timer;

    const finish = (items) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        socket?.close();
      } catch {}
      resolveDone(items);
    };

    const call = (method, params) => {
      pending = method;
      socket.send(JSON.stringify({ id: ++id, method, params }));
    };

    const nextRead = () => {
      if (!queue.length) return finish(found);
      const threadId = queue.shift();
      call('thread/read', { threadId, includeTurns: false });
    };

    try {
      socket = openUnixWebSocket(socketPath);
      timer = setTimeout(() => finish(found), timeoutMs);
      socket.addEventListener('open', () => {
        if (done) return;
        try {
          call('initialize', { clientInfo: { name: 'room', title: 'Room', version: '1' }, capabilities: { experimentalApi: true } });
        } catch {
          finish([]);
        }
      });
      socket.addEventListener('message', ({ data }) => {
        if (done || typeof data !== 'string') return;
        let msg;
        try {
          msg = JSON.parse(data);
        } catch {
          return;
        }
        if (!msg || msg.id !== id) return;
        if (msg.error || !msg.result) {
          if (pending === 'thread/read') return nextRead();
          return finish(found);
        }
        try {
          if (pending === 'initialize') {
            socket.send(JSON.stringify({ method: 'initialized' }));
            return call('thread/loaded/list', {});
          }
          if (pending === 'thread/loaded/list') {
            const rawList = Array.isArray(msg.result.data)
              ? msg.result.data
              : Array.isArray(msg.result.threadIds)
                ? msg.result.threadIds
                : Array.isArray(msg.result.threads)
                  ? msg.result.threads
                  : [];
            const ids = [];
            for (const item of rawList) {
              const tid = typeof item === 'string' ? item : item?.id || item?.threadId;
              if (typeof tid === 'string' && UUID_RE.test(tid)) ids.push(tid.toLowerCase());
            }
            queue = [...new Set(ids)].slice(0, MAX_DAEMON_THREAD_READS);
            return nextRead();
          }
          if (pending === 'thread/read') {
            const thread = msg.result.thread;
            const tid = typeof thread?.id === 'string' ? thread.id.toLowerCase() : null;
            if (tid && UUID_RE.test(tid) && thread?.ephemeral !== true) {
              const cwd = typeof thread?.cwd === 'string' && isAbsolute(thread.cwd) && !thread.cwd.includes('\0') ? thread.cwd : null;
              found.push({
                threadId: tid,
                address: 'codex:' + tid,
                pid: daemonPid,
                cwd,
                viaDaemon: true
              });
            }
            return nextRead();
          }
        } catch {
          finish(found);
        }
      });
      socket.addEventListener('error', () => finish(found));
      socket.addEventListener('close', () => finish(found));
    } catch {
      finish([]);
    }
  });
}

export async function liveCodexSessionsWithDaemon(env = process.env) {
  const byId = new Map();
  for (const entry of liveCodexSessions()) {
    byId.set(entry.threadId, entry);
  }
  const daemonThreads = await queryCodexDaemonLoadedThreads(env);
  for (const entry of daemonThreads) {
    if (!byId.has(entry.threadId)) {
      byId.set(entry.threadId, entry);
    }
  }
  return [...byId.values()];
}
