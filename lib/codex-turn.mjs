import { envelope } from './delivery.mjs';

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
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`INSERT INTO room_activity(address,status,observed_at,cwd,pid) VALUES(?,'busy',?,?,NULL)
      ON CONFLICT(address) DO UPDATE SET status='busy', observed_at=excluded.observed_at`).run(owner,now,process.cwd());
    db.prepare('INSERT OR REPLACE INTO room_codex_turns VALUES(?,?,?,?)').run(owner,endpoint,turnId,expires);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  return { address: owner, active: true, turnId, expires };
}

export function activeCodexTurn(db, recipient) {
  return db.prepare(`SELECT t.endpoint,t.turn_id turnId FROM room_codex_turns t JOIN room_activity a ON a.address=t.address
    WHERE t.address=? AND a.status='busy' AND t.expires>?`).get(recipient,Date.now());
}

// Only a terminal session can grant its own endpoint. Do not consult desktop IPC or discover credentials.
export function steerTurn(grant, message, { timeoutMs = 3500, stillGranted = () => true } = {}) {
  const endpoint = loopbackEndpoint(grant.endpoint);
  return new Promise(resolve => {
    let socket, sent = false, done = false, timer;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket?.close(); } catch { /* transport already closed */ }
      resolve(result);
    };
    const uncertain = () => finish(sent ? 'unknown' : 'unavailable');
    const resetDeadline = () => { clearTimeout(timer); timer = setTimeout(uncertain,timeoutMs); };
    try {
      socket = new WebSocket(endpoint);
      resetDeadline();
      socket.addEventListener('open', () => {
        if (done) return;
        try {
          socket.send(JSON.stringify({ id:1, method:'initialize',
            params:{ clientInfo:{name:'room',title:'Room',version:'1'}, capabilities:{experimentalApi:true} } }));
        } catch { uncertain(); }
      });
      socket.addEventListener('message', ({data}) => {
        if (done || typeof data !== 'string') return;
        let response;
        try { response = JSON.parse(data); } catch { return; }
        if (!response || typeof response !== 'object') return;
        if (response.id === 1 && !sent) {
          if (response.error || !response.result) return finish('unavailable');
          try {
            if (!stillGranted()) return finish('rejected');
            socket.send(JSON.stringify({method:'initialized'}));
            const request = JSON.stringify({id:2,method:'turn/steer',params:{threadId:message.recipient.slice(6),
              expectedTurnId:grant.turnId,input:[{type:'text', text:envelope(message), text_elements:[]}]}});
            sent = true;
            socket.send(request);
            if (!done) resetDeadline();
          } catch { uncertain(); }
        } else if (response.id === 2 && sent) {
          if (response.result?.turnId === grant.turnId) return finish('submitted');
          const err = response.error;
          const rejected = err && ([-32601,-32602].includes(err.code) ||
            (err.code === -32600 && /expected.*turn|turn.*(not active|not found|mismatch|complete)|no active turn/i.test(err.message || '')));
          finish(rejected ? 'rejected' : 'unknown');
        }
      });
      socket.addEventListener('error', uncertain);
      socket.addEventListener('close', uncertain);
    } catch { uncertain(); }
  });
}
