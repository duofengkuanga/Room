import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import { address, assertAllowedHost } from './identity.mjs';
import { nativeDelivery, neutralizeWakeBody } from './delivery.mjs';
import { discoverExternalSessions, unregisterHostEndpoint } from './host-registry.mjs';
import { liveCodexSessionsWithDaemon } from './codex-discovery.mjs';
import { loadSessionMetaMap } from './session-meta.mjs';
import { singleLine } from './terminal-output.mjs';
import { transaction } from './sqlite.mjs';

export function peerAddress(db, input) {
  const canonical = address(input);
  if (!/^(?:pi|antigravity):[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(canonical)) return canonical;
  // Old databases may have distinct mailboxes with different UUID casing.
  if (db.prepare('SELECT 1 FROM peers WHERE address=?').get(canonical)) return canonical;
  const matches = db.prepare('SELECT address FROM peers WHERE address=? COLLATE NOCASE LIMIT 2').all(canonical);
  if (matches.length > 1) throw new Error('Ambiguous session address. Use the exact stored UUID spelling.');
  return matches[0]?.address ?? canonical.toLowerCase();
}

function shortId(host, id) {
  if (host === 'opencode') return 'oc-' + createHash('sha256').update(id).digest('hex').slice(0, 8);
  if (/^[\da-f]{8}-[\da-f-]+$/i.test(id)) return host + '-' + id.slice(0, 8);
  return host + '-' + id;
}

const projectAddress = /^(codex|pi|opencode|grok|hermes|agy|antigravity)\.(.+)$/iu;

export function projectSelector(input) {
  return typeof input === 'string' && !input.includes(':') && projectAddress.test(input) ? input.toLowerCase() : null;
}

function projectName(cwd) {
  if (!cwd || !isAbsolute(cwd)) return null;
  if (!existsSync(cwd)) return basename(cwd) || null;
  // Each linked worktree points to the same repository's common Git directory.
  try {
    const [common, top] = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], {
      cwd, env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000,
    }).trimEnd().split(/\r?\n/);
    if (basename(common) === '.git') return basename(dirname(common));
    if (top) return basename(top);
  } catch { /* A plain directory or a host without Git uses its directory name. */ }
  return basename(cwd) || null;
}

export class Catalog {
  constructor(db, room) {
    this.db = db;
    this.room = room;
    db.exec(`
      CREATE TABLE IF NOT EXISTS room_names (
        address TEXT PRIMARY KEY REFERENCES peers(address), name TEXT UNIQUE COLLATE NOCASE NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_activity (
        address TEXT PRIMARY KEY REFERENCES peers(address), status TEXT NOT NULL, observed_at INTEGER NOT NULL,
        cwd TEXT, pid INTEGER
      );
      CREATE TABLE IF NOT EXISTS room_hosted_receivers (
        address TEXT PRIMARY KEY REFERENCES peers(address)
      );
      CREATE TABLE IF NOT EXISTS room_idle_watches (
        subscriber TEXT NOT NULL, target TEXT NOT NULL, cause TEXT NOT NULL, id TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL, notice TEXT,
        PRIMARY KEY(subscriber, target, cause)
      );
      CREATE TABLE IF NOT EXISTS room_coalesced (head_id TEXT PRIMARY KEY, item_count INTEGER NOT NULL);
    `);
  }

  list() {
    let own = null;
    try {
      own = this.room.session;
    } catch {
      /* Shell observers have no session. */
    }
    const rows = this.db
      .prepare(
        `SELECT p.address, n.name, a.status, a.observed_at, a.cwd, a.pid FROM peers p
      LEFT JOIN room_names n USING(address) LEFT JOIN room_activity a USING(address)
      WHERE NOT EXISTS (SELECT 1 FROM room_offline_reservations r WHERE r.address=p.address)
      ORDER BY CASE WHEN a.cwd = ? THEN 0 ELSE 1 END, p.address`
      )
      .all(process.cwd());
    return rows.map((row) => {
      const split = row.address.indexOf(':');
      const host = row.address.slice(0, split),
        native = row.address.slice(split + 1);
      const id = shortId(host, native);
      const addresses = [...new Set([row.name, id, row.address].filter(Boolean))];
      if (row.address === 'agy:receiver' && !addresses.includes('agy')) addresses.push('agy');
      let status = row.status ?? 'registered';
      if (row.pid && status !== 'offline') {
        try {
          process.kill(row.pid, 0);
        } catch (error) {
          if (error.code === 'ESRCH' || error.code === 'EPERM') status = 'offline';
        }
      }
      return {
        ...row,
        status,
        self: own === row.address,
        kind: host,
        host,
        id,
        session: native,
        addresses,
        ...(host === 'codex' ? { threadId: native } : {}),
        capabilities: {
          v: 1,
          wake: status === 'offline' ? 'unavailable' : status === 'registered' ? 'unverified' : 'available',
          deliveryReceipt: 'none',
          completionReceipt: false,
          noWake: true,
          batch: true,
          busyDelivery:
            host === 'agy'
              ? 'serial'
              : host === 'codex'
                ? 'steer-or-coalesce'
                : ['pi', 'opencode', 'hermes', 'grok'].includes(host)
                  ? 'queued'
                  : 'host-controlled'
        }
      };
    });
  }

  resolve(input) {
    if (typeof input !== 'string' || !input) throw new Error('A session address is required.');
    if (input.includes(':')) return peerAddress(this.db, input);
    assertAllowedHost(input);
    const key = input.toLowerCase();
    const hits = this.list().filter(
      (row) =>
        row.addresses.some((a) => a.toLowerCase() === key) ||
        row.session.toLowerCase() === key ||
        (row.host + '-' + row.session).toLowerCase() === key
    );
    if (hits.length > 1) throw new Error('Ambiguous session address. Use the complete host:session-id.');
    return hits[0]?.address ?? null;
  }

  self() {
    const own = this.room.session;
    return this.list().find(p => p.address === own);
  }

  receiverConnected(cwd = null) {
    transaction(this.db, () => {
      this.db.prepare('INSERT OR IGNORE INTO room_hosted_receivers(address) VALUES(?)').run(this.room.session);
      this.db.prepare("INSERT OR REPLACE INTO room_activity(address,status,observed_at,cwd,pid) VALUES(?,'available',?,?,?)")
        .run(this.room.session, Date.now(), typeof cwd === 'string' && isAbsolute(cwd) && !cwd.includes('\0') ? cwd : null, process.pid);
    });
  }

  receiverDisconnected() {
    this.db.prepare("UPDATE room_activity SET status='offline',observed_at=?,pid=NULL WHERE address=? AND pid=?")
      .run(Date.now(), this.room.session, process.pid);
  }

  async discover() {
    const observed = new Set([
      ...(await this.discoverCodex()),
      ...await this.discoverGrok(),
      ...await this.discoverAntigravity()
    ]);
    const peers = this.list();
    const metaMap = loadSessionMetaMap(peers, process.env);
    const projects = new Map();
    return peers.map(peer => {
      const active = ['codex', 'grok', 'antigravity'].includes(peer.host) ? observed.has(peer.address)
        : Boolean(peer.pid) && peer.status !== 'offline';
      const meta = metaMap.get(peer.address);
      const cwd = peer.cwd || meta?.cwd || null;
      const shouldResolveProject = Boolean(cwd) && (active || peer.status !== 'offline' || peer.self || Boolean(peer.name));
      if (shouldResolveProject && !projects.has(cwd)) projects.set(cwd, projectName(cwd));
      const project = shouldResolveProject ? projects.get(cwd) : cwd ? (basename(cwd) || null) : null;
      const title = meta?.title || null;
      return {
        ...peer,
        cwd,
        project,
        ...(title ? { title } : {}),
        active
      };
    });
  }

  async resolveDirect(input) {
    const parts = !input.includes(':') && projectAddress.exec(input);
    if (parts) {
      const legacy = this.db.prepare('SELECT address FROM room_names WHERE name=?').get(input);
      if (legacy) return legacy.address;
      const [, host, project] = parts;
      const peers = (await this.discover()).filter(p => p.active && !p.self &&
        p.host === host.toLowerCase() && p.project?.toLowerCase() === project.toLowerCase());
      if (peers.length === 1) return peers[0].address;
      if (!peers.length) throw new Error('No other active session matches ' + input + '. Use room who to see available sessions.');
      throw new Error('Ambiguous project address ' + input + '. Choose a session: ' + peers.map(p => p.address).join(', '));
    }
    let target = this.resolve(input);
    if (!target || !this.db.prepare('SELECT 1 FROM peers WHERE address=?').get(target)) {
      if (/^grok[-:]/i.test(input)) await this.discoverGrok();
      else if (/^antigravity[-:]/i.test(input)) await this.discoverAntigravity();
      target = this.resolve(input);
    }
    if (!target) throw new Error('Unknown recipient: ' + input);
    return target;
  }

  async discoverCodex() {
    const enrolled = new Set(
      this.db
        .prepare(
          `SELECT p.address FROM peers p
           WHERE p.address LIKE 'codex:%'
             AND NOT EXISTS (SELECT 1 FROM room_offline_reservations r WHERE r.address = p.address)`
        )
        .all()
        .map((row) => row.address)
    );
    if (!enrolled.size) return [];
    const observe = this.db
      .prepare(`INSERT INTO room_activity(address,status,observed_at,pid,cwd) VALUES(?,'available',?,?,?)
      ON CONFLICT(address) DO UPDATE SET pid=coalesce(excluded.pid, room_activity.pid),cwd=coalesce(excluded.cwd, room_activity.cwd),observed_at=excluded.observed_at,
      status=CASE WHEN room_activity.status IN ('idle','busy') THEN room_activity.status ELSE 'available' END`);
    const active = [];
    for (const entry of await liveCodexSessionsWithDaemon(process.env)) {
      if (!enrolled.has(entry.address)) continue;
      observe.run(entry.address, Date.now(), entry.pid ?? null, entry.cwd ?? null);
      active.push(entry.address);
    }
    return active;
  }

  #recordExternal(sessions, resolveTarget) {
    const insertPeer = this.db.prepare('INSERT OR IGNORE INTO peers(address) VALUES(?)');
    const upsertActivity = this.db.prepare(
      'INSERT OR REPLACE INTO room_activity(address,status,observed_at,cwd,pid) VALUES(?,?,?,?,NULL)'
    );
    const live = new Set();
    const now = Date.now();
    for (const entry of sessions) {
      const target = resolveTarget(entry);
      live.add(target);
      insertPeer.run(target);
      upsertActivity.run(target, entry.status || 'available', now, entry.cwd ?? null);
    }
    return [...live];
  }

  async discoverGrok() {
    const sessions = await discoverExternalSessions('grok');
    return this.#recordExternal(sessions, entry => address('grok:' + entry.id));
  }

  async discoverAntigravity() {
    const sessions = await discoverExternalSessions('antigravity', { home: this.room.home });
    return this.#recordExternal(sessions, entry => peerAddress(this.db, 'antigravity:' + entry.id));
  }

  rename(name, { force = false, clear = false } = {}) {
    const own = this.room.session;
    if (clear) {
      this.db.prepare('DELETE FROM room_names WHERE address=?').run(own);
      return this.self();
    }
    if (typeof name !== 'string' || !/^[a-z\d][a-z\d._-]{0,63}$/i.test(name))
      throw new Error('Invalid session name.');
    assertAllowedHost(name);
    transaction(this.db, () => {
      if (projectAddress.test(name) && this.self()?.name?.toLowerCase() !== name.toLowerCase())
        throw new Error('Names of the form host.project are reserved for project addressing.');
      const collision = this.list().find(
        (row) =>
          row.address !== own &&
          ((row.address === 'agy:receiver' && name.toLowerCase() === 'agy') ||
            [row.id, row.session, row.host + '-' + row.session].some(
              (id) => id.toLowerCase() === name.toLowerCase()
            ))
      );
      if (collision) throw new Error('Name collides with an existing session address.');
      if (force) this.db.prepare('DELETE FROM room_names WHERE name=?').run(name);
      this.db
        .prepare(
          'INSERT INTO room_names(address,name) VALUES(?,?) ON CONFLICT(address) DO UPDATE SET name=excluded.name'
        )
        .run(own, name);
    });
    return this.self();
  }

  async leave(input, { explicit = true } = {}) {
    let target;
    if (input == null) {
      target = this.room.session;
      explicit = false;
    } else {
      target = this.resolve(input);
      if (!target) throw new Error('Unknown session: ' + input);
    }
    const result = transaction(this.db, () => {
      const peer = this.db
        .prepare(
          `SELECT p.address, n.name FROM peers p
           LEFT JOIN room_names n USING(address)
           WHERE p.address=?
             AND NOT EXISTS (SELECT 1 FROM room_offline_reservations r WHERE r.address=p.address)`
        )
        .get(target);
      if (!peer) {
        if (explicit) throw new Error('Unknown session: ' + input);
        return { address: target, removed: false, historyRetained: false };
      }
      this.db.prepare('DELETE FROM room_enrolled_sessions WHERE address=?').run(target);
      this.db.prepare('DELETE FROM room_names WHERE address=?').run(target);
      this.db.prepare('DELETE FROM room_activity WHERE address=?').run(target);
      this.db.prepare('DELETE FROM room_hosted_receivers WHERE address=?').run(target);
      this.db.prepare('DELETE FROM room_codex_turns WHERE address=?').run(target);
      this.db.prepare('DELETE FROM room_idle_watches WHERE subscriber=? OR target=?').run(target, target);
      const hasMessages = Boolean(
        this.db.prepare('SELECT 1 FROM messages WHERE sender=? OR recipient=? LIMIT 1').get(target, target)
      );
      if (hasMessages) {
        this.db.prepare('INSERT OR IGNORE INTO room_offline_reservations(address) VALUES (?)').run(target);
      } else {
        this.db.prepare('DELETE FROM room_offline_reservations WHERE address=?').run(target);
        this.db.prepare('DELETE FROM peers WHERE address=?').run(target);
      }
      return {
        address: target,
        ...(peer.name ? { name: peer.name } : {}),
        removed: true,
        historyRetained: hasMessages
      };
    });
    const split = target.indexOf(':');
    const id = split > 0 ? shortId(target.slice(0, split), target.slice(split + 1)) : null;
    const aliases = [id, result.name, ...(target === 'agy:receiver' ? ['agy'] : [])].filter(Boolean);
    try {
      const cleanup = await unregisterHostEndpoint(target, this.room.home, process.env, aliases);
      const lark = cleanup?.lark;
      if (lark && (lark.watches || lark.partyMembers || lark.partyAsks || lark.hubTargets)) {
        result.unbound = { lark };
      }
    } catch {}
    return result;
  }

  async subscribe(input, cause = '') {
    const target = this.resolve(input);
    if (target?.startsWith('lan:')) throw new Error('Remote idle subscriptions are unavailable.');
    const subscriber = this.room.session;
    if (target === subscriber) throw new Error('Choose another session.');
    const ready = transaction(this.db, () => {
      this.db.prepare('DELETE FROM room_idle_watches WHERE expires <= ?').run(Date.now());
      const peer = this.list().find(row => row.address === target);
      if (!peer) throw new Error('Unknown idle-notification target.');
      if (!cause && ['idle', 'offline'].includes(peer.status)) return peer;
      this.armDuringCommit(target, cause);
    });
    if (!ready) return { target, status: 'subscribed' };
    const id = randomUUID();
    await this.room.send(subscriber, '[Room idle notice] ' + target + ' is ' + ready.status + '.', id, { noWake: true });
    return { target, status: ready.status, observed_at: ready.observed_at, notice: id };
  }

  armDuringCommit(target, cause) {
    const subscriber = this.room.session;
    if (subscriber === target || target.startsWith('lan:'))
      throw new Error('Idle subscription requires another local session.');
    this.db
      .prepare(
        `INSERT INTO room_idle_watches(subscriber,target,cause,id,expires) VALUES(?,?,?,?,?)
         ON CONFLICT(subscriber,target,cause) DO NOTHING`
      )
      .run(subscriber, target, cause, randomUUID(), Date.now() + 6 * 3600000);
  }

  async activity(status, cwd = process.cwd(), pid = null, evidence) {
    if (!['idle', 'busy', 'offline'].includes(status)) throw new Error('Expected idle, busy or offline.');
    const own = this.room.session;
    transaction(this.db, () => {
      if (pid === null) {
        const receiver = this.db.prepare('SELECT cwd,pid FROM room_hosted_receivers JOIN room_activity USING(address) WHERE address=?').get(own);
        if (receiver) {
          cwd = receiver.cwd;
          pid = receiver.pid;
          if (!pid) status = 'offline';
        }
      }
      this.db
        .prepare('INSERT OR REPLACE INTO room_activity VALUES(?,?,?,?,?)')
        .run(own, status, Date.now(), cwd, pid);
      this.db.prepare('DELETE FROM room_idle_watches WHERE expires <= ?').run(Date.now());
      if (status !== 'busy') {
        const ready = this.db.prepare('UPDATE room_idle_watches SET notice=? WHERE id=?');
        const reply = this.db.prepare(
          'SELECT id,body FROM messages WHERE reply_to=? AND sender=? AND recipient=? ORDER BY rowid DESC LIMIT 1'
        );
        for (const sub of this.db
          .prepare('SELECT * FROM room_idle_watches WHERE target=? AND notice IS NULL')
          .all(own)) {
          let result = sub.cause && reply.get(sub.cause, own, sub.subscriber);
          if (!result && sub.cause && evidence?.id === sub.cause && typeof evidence.text === 'string') {
            const request = this.db
              .prepare('SELECT 1 FROM messages WHERE id=? AND sender=? AND recipient=?')
              .get(sub.cause, sub.subscriber, own);
            if (request) result = { body: evidence.text };
          }
          let text = '[Room idle notice] ' + own + ' is ' + status + '.';
          // Codex already receives explicit replies via wait, steer or queue.
          if (result?.id && sub.subscriber.startsWith('codex:')) text += '\n关联回信 ID: ' + result.id;
          else if (result) text += '\nAssociated result: ' + neutralizeWakeBody([...result.body].slice(0, 3000).join(''));
          ready.run(text, sub.id);
        }
      }
    });
    if (status === 'idle' && own.startsWith('codex:')) await this.flushDeferred(own);
    for (const sub of this.db
      .prepare('SELECT * FROM room_idle_watches WHERE target=? AND notice IS NOT NULL')
      .all(own)) {
      try {
        await this.room.send(sub.subscriber, sub.notice, sub.id);
        this.db.prepare('DELETE FROM room_idle_watches WHERE id=?').run(sub.id);
      } catch (error) {
        if (error?.stored === true || /Unknown recipient/i.test(error.message)) {
          this.db.prepare('DELETE FROM room_idle_watches WHERE id=?').run(sub.id);
        }
        console.error('Room idle notice delivery failed:', singleLine(error.message));
      }
    }
    return { address: own, status };
  }
  deferIfBusy(message) {
    return Boolean(
      this.db
        .prepare(
          `UPDATE messages SET delivery='deferred'
      WHERE id=? AND delivery='unknown' AND EXISTS
      (SELECT 1 FROM room_activity WHERE address=messages.recipient AND status='busy')`
        )
        .run(message.id).changes
    );
  }

  async flushDeferred(target) {
    const deliver = nativeDelivery(target);
    if (!deliver) return;
    // Commit the claim before invoking the host, so recovery cannot duplicate a turn.
    const rows = this.db
      .prepare(`UPDATE messages SET delivery='unknown' WHERE recipient=? AND delivery='deferred' RETURNING *`)
      .all(target);
    const groups = new Map();
    for (const msg of rows) {
      const row = this.room.channels.decorate(msg);
      const cursor = this.db
        .prepare('SELECT seq FROM room_cursors WHERE channel=? AND consumer=?')
        .get(row.channel, target);
      if (cursor && row.seq <= cursor.seq) {
        this.db
          .prepare("UPDATE messages SET delivery='skipped', detail='Already read before idle' WHERE id=?")
          .run(row.id);
        continue;
      }
      const key = JSON.stringify([row.channel, row.sender]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    for (const list of groups.values()) {
      list.sort((a, b) => a.seq - b.seq);
      const head = list.at(-1);
      if (list.length > 1)
        this.db.prepare('INSERT OR IGNORE INTO room_coalesced VALUES(?,?)').run(head.id, list.length);
      const previewItems = list.slice(0, 20).map((m) =>
        '#' + m.seq + ' ' + m.id + ': ' + neutralizeWakeBody([...singleLine(m.body)].slice(0, 200).join('')));
      if (list.length > 20) previewItems.push('... and ' + (list.length - 20) + ' more');
      const body =
        list.length === 1
          ? head.body
          : list.length +
            ' unread Room messages. Read ' +
            head.channel +
            ' for the complete history.\n' +
            previewItems.join('\n');
      let outcome;
      try {
        outcome = await deliver({ ...head, body });
      } catch (error) {
        console.error('Room deferred delivery failed:', singleLine(error?.message || String(error)));
        outcome = null;
      }
      const delivery = outcome?.delivery || 'unknown';
      const detail = outcome?.delivery ? (outcome.detail ?? null) : 'Deferred delivery outcome unknown; do not resend.';
      const update = this.db.prepare('UPDATE messages SET delivery=?,detail=? WHERE id=?');
      for (const m of list) update.run(delivery, detail, m.id);
    }
  }
}
