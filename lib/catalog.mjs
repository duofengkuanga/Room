import { createHash, randomUUID } from 'node:crypto';
import { address, assertAllowedHost } from './identity.mjs';
import { nativeDelivery } from './delivery.mjs';
import { liveCodexSessions } from './codex-discovery.mjs';

function shortId(host, id) {
  if (host === 'opencode') return 'oc-' + createHash('sha256').update(id).digest('hex').slice(0, 8);
  if (/^[\da-f]{8}-[\da-f-]+$/i.test(id)) return host + '-' + id.slice(0, 8);
  return host + '-' + id;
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
      let status = row.status ?? 'registered';
      if (row.pid && status !== 'offline') {
        try {
          process.kill(row.pid, 0);
        } catch (error) {
          if (error.code === 'ESRCH') status = 'offline';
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
    if (input.includes(':')) return address(input);
    assertAllowedHost(input);
    const key = input.toLowerCase();
    if (key === 'agy' && this.room.peers().includes('agy:receiver')) return 'agy:receiver';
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
    return this.list().find((p) => p.address === this.room.session);
  }

  discoverCodex() {
    const known = this.db.prepare('INSERT OR IGNORE INTO peers(address) VALUES(?)');
    const observe = this.db
      .prepare(`INSERT INTO room_activity(address,status,observed_at,pid) VALUES(?,'available',?,?)
      ON CONFLICT(address) DO UPDATE SET pid=excluded.pid,observed_at=excluded.observed_at,
      status=CASE WHEN room_activity.status IN ('idle','busy') THEN room_activity.status ELSE 'available' END`);
    for (const entry of liveCodexSessions()) {
      known.run(entry.address);
      observe.run(entry.address, Date.now(), entry.pid);
    }
  }

  async discoverGrok() {
    const { listGrokSessions } = await import('../integrations/hosts/grok.mjs');
    const { sessions } = await listGrokSessions();
    for (const entry of sessions) {
      const target = address('grok:' + entry.id);
      this.db.prepare('INSERT OR IGNORE INTO peers(address) VALUES(?)').run(target);
      this.db
        .prepare(
          'INSERT OR REPLACE INTO room_activity(address,status,observed_at,cwd,pid) VALUES(?,?,?,?,NULL)'
        )
        .run(target, entry.status || 'available', Date.now(), entry.cwd ?? null);
    }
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
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const collision = this.list().find(
        (row) =>
          row.address !== own &&
          [row.id, row.session, row.host + '-' + row.session].some(
            (id) => id.toLowerCase() === name.toLowerCase()
          )
      );
      if (collision) throw new Error('Name collides with an existing session address.');
      if (force) this.db.prepare('DELETE FROM room_names WHERE name=?').run(name);
      this.db
        .prepare(
          'INSERT INTO room_names(address,name) VALUES(?,?) ON CONFLICT(address) DO UPDATE SET name=excluded.name'
        )
        .run(own, name);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.self();
  }

  async subscribe(input, cause = '') {
    const target = this.resolve(input);
    if (!target || !this.room.peers().includes(target)) throw new Error('Unknown idle-notification target.');
    const subscriber = this.room.session;
    if (target === subscriber) throw new Error('Choose another session.');
    const now = Date.now();
    let current, id;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM room_idle_watches WHERE expires <= ?').run(now);
      current = this.list().find((row) => row.address === target);
      if (!cause && ['idle', 'offline'].includes(current.status)) id = randomUUID();
      else {
        this.db
          .prepare(
            'INSERT OR IGNORE INTO room_idle_watches(subscriber,target,cause,id,expires) VALUES(?,?,?,?,?)'
          )
          .run(subscriber, target, cause, randomUUID(), now + 6 * 3600000);
        id = this.db
          .prepare('SELECT id FROM room_idle_watches WHERE subscriber=? AND target=? AND cause=?')
          .get(subscriber, target, cause).id;
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (!cause && ['idle', 'offline'].includes(current.status)) {
      // The caller is already active; persist the immediate notice in its own inbox, without a redundant wake.
      await this.room.send(subscriber, '[Room idle notice] ' + target + ' is ' + current.status + '.', id, {
        noWake: true
      });
      return { target, status: current.status, observed_at: current.observed_at, notice: id };
    }
    return { target, status: 'subscribed' };
  }

  armDuringCommit(target, cause) {
    const subscriber = this.room.session;
    if (subscriber === target || target.startsWith('lan:'))
      throw new Error('Idle subscription requires another local session.');
    this.db
      .prepare(
        'INSERT OR IGNORE INTO room_idle_watches(subscriber,target,cause,id,expires) VALUES(?,?,?,?,?)'
      )
      .run(subscriber, target, cause, randomUUID(), Date.now() + 6 * 3600000);
  }

  async activity(status, cwd = process.cwd(), pid = null, evidence) {
    if (!['idle', 'busy', 'offline'].includes(status)) throw new Error('Expected idle, busy or offline.');
    const own = this.room.session;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('INSERT OR REPLACE INTO room_activity VALUES(?,?,?,?,?)')
        .run(own, status, Date.now(), cwd, pid);
      this.db.prepare('DELETE FROM room_idle_watches WHERE expires <= ?').run(Date.now());
      if (status !== 'busy') {
        const ready = this.db.prepare('UPDATE room_idle_watches SET notice=? WHERE id=?');
        const reply = this.db.prepare(
          'SELECT body FROM messages WHERE reply_to=? AND sender=? AND recipient=? ORDER BY rowid DESC LIMIT 1'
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
          const text =
            '[Room idle notice] ' +
            own +
            ' is ' +
            status +
            '.' +
            (result ? '\nAssociated result: ' + result.body.slice(0, 3000) : '');
          ready.run(text, sub.id);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (status === 'idle' && own.startsWith('codex:')) await this.flushDeferred(own);
    for (const sub of this.db
      .prepare('SELECT * FROM room_idle_watches WHERE target=? AND notice IS NOT NULL')
      .all(own)) {
      await this.room.send(sub.subscriber, sub.notice, sub.id);
      this.db.prepare('DELETE FROM room_idle_watches WHERE id=?').run(sub.id);
    }
    return { address: own, status };
  }
  deferIfBusy(message) {
    return Boolean(
      this.db
        .prepare(
          `UPDATE messages SET delivery='deferred'
      WHERE id=? AND delivery='stored' AND EXISTS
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
      const body =
        list.length === 1
          ? head.body
          : list.length +
            ' unread Room messages. Read ' +
            head.channel +
            ' for the complete history.\n' +
            list.map((m) => '#' + m.seq + ' ' + m.id + ': ' + m.body.slice(0, 200)).join('\n');
      const outcome = await deliver({ ...head, body });
      const update = this.db.prepare('UPDATE messages SET delivery=?,detail=? WHERE id=?');
      for (const m of list) update.run(outcome.delivery, outcome.detail, m.id);
    }
  }
}
