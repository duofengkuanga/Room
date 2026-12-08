import { lstatSync, readlinkSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, isAbsolute, resolve } from 'node:path';
import { transaction } from './sqlite.mjs';

const grantLifetimeMs = 15 * 60 * 1000;

export function prepareCodexTurns(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS room_codex_turns (
      address TEXT PRIMARY KEY REFERENCES peers(address), endpoint TEXT NOT NULL,
      turn_id TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS room_turn_end_insert AFTER INSERT ON room_activity
      WHEN NEW.status != 'busy' BEGIN DELETE FROM room_codex_turns WHERE address=NEW.address; END;
    CREATE TRIGGER IF NOT EXISTS room_turn_end_update AFTER UPDATE OF status ON room_activity
      WHEN NEW.status != 'busy' BEGIN DELETE FROM room_codex_turns WHERE address=NEW.address; END;
  `);
}

function loopbackEndpoint(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Expected a loopback WebSocket endpoint.'); }
  if (!['ws:', 'wss:'].includes(url.protocol) || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      !url.port || url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
    throw new Error('Expected ws://127.0.0.1:port/ or an IPv6 loopback WebSocket with no credentials or query.');
  }
  return url.href;
}

export function reportCodexTurn(db, owner, report) {
  if (!owner.startsWith('codex:') || owner.slice(6) !== process.env.CODEX_THREAD_ID?.toLowerCase()) {
    throw new Error('Only the current Codex thread can report its turn.');
  }
  if (report === null) {
    db.prepare('DELETE FROM room_codex_turns WHERE address=?').run(owner);
    return { address: owner, active: false };
  }
  const endpoint = loopbackEndpoint(report?.endpoint);
  const turnId = report?.turnId;
  if (typeof turnId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(turnId)) {
    throw new Error('The current native Codex turn ID is required.');
  }
  const now = Date.now(), expires = now + grantLifetimeMs;
  transaction(db, () => {
    db.prepare(`INSERT INTO room_activity(address,status,observed_at,cwd,pid) VALUES(?,'busy',?,?,NULL)
      ON CONFLICT(address) DO UPDATE SET status='busy', observed_at=excluded.observed_at`).run(owner,now,process.cwd());
    db.prepare('INSERT OR REPLACE INTO room_codex_turns VALUES(?,?,?,?)').run(owner,endpoint,turnId,expires);
  });
  return { address: owner, active: true, turnId, expires };
}

export function activeCodexTurn(db, recipient) {
  return db.prepare(`SELECT t.endpoint,t.turn_id turnId FROM room_codex_turns t JOIN room_activity a ON a.address=t.address
    WHERE t.address=? AND a.status='busy' AND t.expires>?`).get(recipient,Date.now());
}

// Only use the public app-server socket reported by the selected CLI, never desktop IPC.
function daemonSocket(path) {
  if (!isAbsolute(path)) throw new Error('Expected an absolute Codex socket path.');
  // The managed daemon uses a symlink. Bun on macOS cannot realpath a socket.
  const socketPath = lstatSync(path).isSymbolicLink() ? resolve(dirname(path), readlinkSync(path)) : path;
  const socket = lstatSync(socketPath), parent = statSync(dirname(socketPath));
  if (!socket.isSocket() || socket.uid !== process.getuid() || (socket.mode & 0o077) ||
      parent.uid !== process.getuid() || (parent.mode & 0o022)) throw new Error('Unsafe Codex socket.');
  if (process.versions.bun) return new WebSocket('ws+unix://' + socketPath + ':/');

  // Node's WebSocket dispatcher needs an HTTP upgrade over the Unix socket.
  return new WebSocket('ws://room.invalid/', { dispatcher: {
    dispatch({ headers }, handler) {
      const req = request({ socketPath, headers: { ...headers, connection: 'Upgrade', upgrade: 'websocket' } });
      handler.onConnect(() => req.destroy());
      req.on('upgrade', (res, stream, head) => {
        if (head.length) stream.unshift(head);
        handler.onUpgrade(res.statusCode, res.rawHeaders.map(value => Buffer.from(value)), stream);
      });
      req.on('response', res => { res.destroy(); handler.onError(new Error('Codex refused the upgrade.')); });
      req.on('error', error => handler.onError(error));
      req.end();
      return true;
    },
  } });
}

export function steerTurn(grant, threadId, text, { timeoutMs = 3500, stillGranted = () => true } = {}) {
  return new Promise(resolve => {
    let socket, pending, done = false, timer, id = 0;
    let turnId = grant.turnId;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket?.close(); } catch { /* transport already closed */ }
      resolve(result);
    };
    const uncertain = () => finish(pending === 'turn/steer' ? 'unknown' : 'unavailable');
    const call = (method, params) => {
      pending = method;
      socket.send(JSON.stringify({id: ++id, method, params}));
    };
    const resetDeadline = () => { clearTimeout(timer); timer = setTimeout(uncertain,timeoutMs); };
    try {
      socket = grant.endpoint ? new WebSocket(loopbackEndpoint(grant.endpoint)) : daemonSocket(grant.socketPath);
      resetDeadline();
      socket.addEventListener('open', () => {
        if (done) return;
        try {
          call('initialize', {clientInfo:{name:'room', title:'Room', version:'1'}, capabilities:{experimentalApi:true}});
        } catch { uncertain(); }
      });
      socket.addEventListener('message', ({data}) => {
        if (done || typeof data !== 'string') return;
        let response;
        try { response = JSON.parse(data); } catch { return; }
        if (!response || response.id !== id) return;
        const {result, error} = response;
        if (pending === 'turn/steer') {
          if (!error && result?.turnId === turnId) return finish('submitted');
          const rejected = error && !result && ([-32601,-32602].includes(error.code) ||
            (error.code === -32600 && /expected.*turn|turn.*(not active|not found|mismatch|complete)|no active turn/i.test(error.message || '')));
          return finish(rejected ? 'rejected' : 'unknown');
        }
        if (error || !result) return finish('unavailable');
        try {
          if (pending === 'initialize') {
            socket.send(JSON.stringify({method:'initialized'}));
            if (!turnId) return call('thread/read', {threadId, includeTurns:false});
          } else if (pending === 'thread/read') {
            if (result.thread?.id !== threadId || result.thread.status?.type !== 'active') return finish('unavailable');
            return call('thread/turns/list', {threadId, limit:1, sortDirection:'desc', itemsView:'notLoaded'});
          } else if (pending === 'thread/turns/list') {
            const turn = result.data?.[0];
            if (turn?.status !== 'inProgress' || typeof turn.id !== 'string' || !turn.id) return finish('unavailable');
            turnId = turn.id;
          }
          if (!turnId || !stillGranted()) return finish('rejected');
          call('turn/steer', {threadId, expectedTurnId:turnId, input:[{type:'text', text, text_elements:[]}]});
          if (!done) resetDeadline();
        } catch { uncertain(); }
      });
      socket.addEventListener('error', uncertain);
      socket.addEventListener('close', uncertain);
    } catch { uncertain(); }
  });
}
