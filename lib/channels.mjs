import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { address } from './identity.mjs';
import { peerAddress } from './catalog.mjs';
import { transaction } from './sqlite.mjs';

const maxBody = 100_000;
export const waitedReplyDetail = 'Reply claimed by room wait.';
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function dmChannel(a, b) {
  return 'dm-' + digest([address(a), address(b)].sort()).slice(0, 40);
}

export function batchBody(path) {
  if (statSync(path).size > maxBody) throw new Error('Batch file exceeds the message limit.');
  const tasks = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > 100 ||
      !tasks.every(task => typeof task === 'string' && task.trim())) {
    throw new Error('Expected an array of 1 to 100 non-empty task strings.');
  }
  const body = 'Room batch: ' + tasks.length + ' related tasks. Return one combined result.\n' +
    tasks.map((task, i) => '\n[Task ' + (i + 1) + ']\n' + task).join('\n');
  if (Buffer.byteLength(body) > maxBody) throw new Error('Batch exceeds the message limit.');
  return { body, items: tasks.length };
}

function mentions(body) {
  // @{host:native id} permits spaces in native addresses. Plain mentions also accept OCS-style aliases.
  const names = new Set();
  for (const match of body.matchAll(/@(?:\{([^{}\r\n]+)\}|([A-Za-z0-9][A-Za-z0-9_.:-]*))/g)) {
    if (match.index && /[A-Za-z0-9_.+@/-]/.test(body[match.index - 1])) continue;
    const name = match[1] ?? match[2].replace(/[.:]+$/, '');
    names.add(name);
  }
  return [...names];
}

function sequence(value, minimum) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error('Invalid channel sequence.');
  return value;
}

function checkChannel(name) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) throw new Error('Invalid channel name.');
}

const wakeByDelivery = {
  unknown: 'unknown', unavailable: 'failed', failed: 'failed', stored: 'parked', parked: 'parked',
  deferred: 'deferred', queued: 'accepted', submitted: 'accepted', accepted: 'accepted',
  skipped: 'skipped', none: 'none',
};

export function wakeState(delivery) {
  return Object.hasOwn(wakeByDelivery, delivery) ? wakeByDelivery[delivery] : 'unknown';
}

function outcome(deliveries, quiet) {
  if (quiet && !deliveries.some(status => ['unknown','unavailable','failed'].includes(status))) return 'skipped';
  if (!deliveries.length) return 'none';
  return ['unknown', 'unavailable', 'failed', 'stored', 'parked', 'deferred', 'queued', 'submitted', 'skipped']
    .find(state => deliveries.includes(state)) ?? deliveries[0];
}

export class Channels {
  #db;
  #actor;
  #dispatch;
  #resolve;
  #arm;

  constructor(db, actor, dispatch, resolve, arm) {
    this.#db = db;
    this.#actor = actor;
    this.#dispatch = dispatch;
    this.#resolve = resolve;
    this.#arm = arm;
    db.exec(`
      CREATE TABLE IF NOT EXISTS room_channels (
        channel TEXT PRIMARY KEY NOT NULL, peer_a TEXT, peer_b TEXT
      );
      CREATE TABLE IF NOT EXISTS room_posts (
        id TEXT PRIMARY KEY NOT NULL, channel TEXT NOT NULL REFERENCES room_channels(channel),
        seq INTEGER NOT NULL, sender TEXT NOT NULL, body TEXT NOT NULL, ts TEXT NOT NULL,
        reply_seq INTEGER, quiet INTEGER NOT NULL, names TEXT NOT NULL, batch_items INTEGER NOT NULL DEFAULT 1, target_spec TEXT NOT NULL, unmatched TEXT NOT NULL,
        UNIQUE(channel, seq)
      );
      CREATE TABLE IF NOT EXISTS room_notifications (
        message_id TEXT PRIMARY KEY NOT NULL REFERENCES messages(id),
        post_id TEXT NOT NULL REFERENCES room_posts(id)
      );
      CREATE TABLE IF NOT EXISTS room_project_dms (
        post_id TEXT PRIMARY KEY REFERENCES room_posts(id), selector TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS room_notification_post ON room_notifications(post_id);
      CREATE TABLE IF NOT EXISTS room_cursors (
        channel TEXT NOT NULL REFERENCES room_channels(channel), consumer TEXT NOT NULL, seq INTEGER NOT NULL,
        PRIMARY KEY(channel, consumer)
      );
    `);
    // Old clients still append flat messages. Bootstrap tracking once, atomically with the triggers.
    const tracking = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='room_flat_pending'");
    if (!tracking.get()) {
      transaction(db, () => {
        if (tracking.get()) return;
        db.exec(`
        CREATE TABLE IF NOT EXISTS room_flat_pending (message_id TEXT PRIMARY KEY) WITHOUT ROWID;
        INSERT OR IGNORE INTO room_flat_pending SELECT id FROM messages m WHERE NOT EXISTS
          (SELECT 1 FROM room_notifications n WHERE n.message_id=m.id);
        CREATE TRIGGER IF NOT EXISTS room_track_flat AFTER INSERT ON messages BEGIN
          INSERT OR IGNORE INTO room_flat_pending VALUES (NEW.id);
        END;
        CREATE TRIGGER IF NOT EXISTS room_untrack_linked AFTER INSERT ON room_notifications BEGIN
          DELETE FROM room_flat_pending WHERE message_id=NEW.message_id;
        END;
        CREATE TRIGGER IF NOT EXISTS room_retrack_unlinked AFTER DELETE ON room_notifications BEGIN
          INSERT OR IGNORE INTO room_flat_pending VALUES (OLD.message_id);
        END;
        `);
      });
    }
    if (db.prepare('SELECT 1 FROM room_flat_pending LIMIT 1').get()) {
      transaction(db, () => {
        const missing = db.prepare(`SELECT m.id FROM room_flat_pending q CROSS JOIN messages m ON m.id=q.message_id
          WHERE NOT EXISTS (SELECT 1 FROM room_notifications n WHERE n.message_id=m.id) ORDER BY m.rowid`).all();
        const message = db.prepare('SELECT * FROM messages WHERE id=?');
        for (const {id} of missing) {
          const m = message.get(id);
          const channel = dmChannel(m.sender, m.recipient);
          this.#create(channel, [m.sender, m.recipient]);
          const parent = m.reply_to && db.prepare(`SELECT p.seq FROM room_posts p JOIN room_notifications n ON n.post_id=p.id
            WHERE n.message_id=? AND p.channel=?`).get(m.reply_to, channel);
          // An old client could reuse a public post ID which had no direct-mail row.
          const postId = db.prepare('SELECT 1 FROM room_posts WHERE id=?').get(m.id) ? randomUUID() : m.id;
          this.#insert(channel, postId, m.sender, m.body, m.created_at, parent?.seq ?? null, false, mentions(m.body), 1, JSON.stringify([m.recipient, []]), []);
          db.prepare('INSERT INTO room_notifications VALUES (?, ?)').run(m.id, postId);
        }
        db.exec('DELETE FROM room_flat_pending');
      });
    }
  }

  #self() {
    if (!this.#actor) throw new Error('A registered sender is required.');
    return this.#actor;
  }

  #create(channel, peers) {
    this.#db.prepare('INSERT OR IGNORE INTO room_channels(channel,peer_a,peer_b) VALUES (?,?,?)')
      .run(channel, peers?.[0] ?? null, peers?.[1] ?? null);
  }

  #channel(name) {
    checkChannel(name);
    const info = this.#db.prepare('SELECT * FROM room_channels WHERE channel=?').get(name);
    if ((info?.peer_a || name.startsWith('dm-') || name.startsWith('lan-')) &&
        (!this.#actor || !info || ![info.peer_a, info.peer_b].includes(this.#actor))) {
      throw new Error('Private channel is not available to this session.');
    }
    return info;
  }

  #insert(channel, id, sender, body, ts, replySeq, quiet, names, batchItems, targetSpec, unmatched) {
    const { seq } = this.#db.prepare('SELECT COALESCE(MAX(seq),0)+1 seq FROM room_posts WHERE channel=?').get(channel);
    this.#db.prepare('INSERT INTO room_posts (id,channel,seq,sender,body,ts,reply_seq,quiet,names,batch_items,target_spec,unmatched) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, channel, seq, sender, body, ts, replySeq, Number(quiet), JSON.stringify(names), batchItems, targetSpec, JSON.stringify(unmatched));
  }

  lookup(messageId) {
    return this.#db.prepare(`SELECT p.channel,p.seq,p.reply_seq,c.peer_a FROM room_notifications n
      JOIN room_posts p ON p.id=n.post_id JOIN room_channels c ON c.channel=p.channel WHERE n.message_id=?
      AND EXISTS (SELECT 1 FROM messages m WHERE m.id=n.message_id AND (? IN (m.sender,m.recipient)))`)
      .get(messageId, this.#actor);
  }

  decorate(message) {
    if (!message) return message;
    const p = this.lookup(message.id);
    if (!p) return message;
    return { ...message, channel: p.channel, seq: p.seq, reply_to_seq: p.reply_seq };
  }

  direct(recipient, body, id, parent, options = {}) {
    recipient = peerAddress(this.#db, recipient);
    const channel = dmChannel(this.#self(), recipient);
    return this.#publish(channel, body, { ...options, id, replyTo: parent?.seq, direct: recipient, parentId: parent?.id })
      .then(post => post.idle?.length ? { ...post.deliveries[0], idle: post.idle[0] } : post.deliveries[0]);
  }

  savedProjectRecipient(id, selector) {
    return this.#db.prepare(`SELECT m.recipient FROM room_project_dms r JOIN messages m ON m.id=r.post_id
      WHERE r.post_id=? AND r.selector=? AND m.sender=?`).get(id, selector, this.#self())?.recipient;
  }

  send(channel, body, options = {}) {
    this.#channel(channel);
    const { id, replyTo, noWake, resolve, batchItems, extraTargets, notifyWhenIdle, authorizeStore } = options;
    return this.#publish(channel, body, { id, replyTo, noWake, resolve, batchItems, extraTargets, notifyWhenIdle, authorizeStore });
  }

  async #publish(channel, body, { id = randomUUID(), replyTo, noWake = false, resolve, direct, parentId, batchItems = 1, extraTargets = [], notifyWhenIdle = false, parkOffline = false, authorizeStore, selector }) {
    const sender = this.#self();
    if (parkOffline && (!direct || sender.startsWith('lan:') || direct.startsWith('lan:'))) {
      throw new Error('Offline address reservations are only available for local direct messages.');
    }
    if (typeof body !== 'string' || !body.trim()) throw new Error('Message text is required.');
    if (!direct && Buffer.byteLength(body) > maxBody) throw new Error('Channel message exceeds the message limit.');
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) throw new Error('Invalid message ID.');
    if (!Number.isSafeInteger(batchItems) || batchItems < 1 || batchItems > 100) throw new Error('Invalid batch count.');
    const explicit = [...new Set(extraTargets.map(target => peerAddress(this.#db, target)))].sort();
    if (notifyWhenIdle && noWake) throw new Error('A silent message cannot request an idle notification.');
    if (notifyWhenIdle && (direct === sender || direct?.startsWith('lan:'))) throw new Error('Choose a different local idle-notification target.');
    const replySeq = replyTo == null ? null : sequence(replyTo, 1);
    const db = this.#db;
    let replay = false;
    let projectReplay = false;
    const stored = transaction(db, () => {
      const reserved = db.prepare('SELECT 1 FROM room_offline_reservations WHERE address=?');
      const existing = db.prepare('SELECT * FROM room_posts WHERE id=?').get(id);
      const route = existing && db.prepare('SELECT selector FROM room_project_dms WHERE post_id=?').get(id);
      if (existing && selector) {
        if (route) {
          if (route.selector !== selector) throw new Error('This message ID is already in use.');
          // Another sender process may have committed this ID while discovery was in progress.
          [direct] = JSON.parse(existing.target_spec);
          channel = dmChannel(sender, direct);
        } else if (!db.prepare('SELECT 1 FROM room_names WHERE name=? AND address=?').get(selector, direct)) {
          throw new Error('This message ID is already in use.');
        }
      }
      const targetSpec = JSON.stringify(notifyWhenIdle ? [direct ?? null, explicit, true] : [direct ?? null, explicit]);
      if (direct && !parkOffline && reserved.get(direct)) throw new Error('Unknown recipient. Register the target session with Room first.');
      if (existing) {
        if (existing.channel !== channel || existing.sender !== sender || existing.body !== body ||
            existing.target_spec !== targetSpec || existing.reply_seq !== replySeq || existing.batch_items !== batchItems || Boolean(existing.quiet) !== noWake) throw new Error('This message ID is already in use.');
        replay = true;
        projectReplay = Boolean(selector || route);
        if (selector && !route) db.prepare('INSERT INTO room_project_dms(post_id,selector) VALUES(?,?)').run(id, selector);
        return existing;
      }
      if (direct && parkOffline && !db.prepare('SELECT 1 FROM peers WHERE address=?').get(direct)) {
        const split = direct.indexOf(':'), host = direct.slice(0,split), native = direct.slice(split+1);
        if (direct.includes('@') || ['surface','cmux'].includes(host) ||
            (['pi','antigravity'].includes(host) && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(native)) ||
            (host === 'opencode' && !/^ses_[a-z0-9]{1,51}$/i.test(native)) ||
            (host === 'agy' && native !== 'receiver')) {
          throw new Error('Offline delivery requires a complete local native session address.');
        }
        db.prepare('INSERT INTO peers(address) VALUES (?)').run(direct);
        db.prepare('INSERT INTO room_offline_reservations(address) VALUES (?)').run(direct);
      }
      const parked = direct && Boolean(reserved.get(direct));
      const info = direct ? null : this.#channel(channel);
      const parent = replySeq === null ? null : db.prepare('SELECT * FROM room_posts WHERE channel=? AND seq=?').get(channel, replySeq);
      if (replySeq !== null && !parent) throw new Error('Reply sequence not found in this channel.');
      const names = mentions(body);
      const targets = new Set(explicit);
      const unmatched = [];
      if (direct) targets.add(direct);
      else {
        for (const name of names) {
          const found = (resolve ?? this.#resolve)(name);
          if (!found) { unmatched.push(name); continue; }
          const target = peerAddress(db, found);
          if (reserved.get(target) || !db.prepare('SELECT 1 FROM peers WHERE address=?').get(target)) unmatched.push(name);
          else targets.add(target);
        }
        if (parent) targets.add(parent.sender);
        if (info?.peer_a && !targets.size && !names.length) targets.add(info.peer_a === sender ? info.peer_b : info.peer_a);
        targets.delete(sender);
      }
      for (const target of targets) {
        if ((!parked && reserved.get(target)) || !db.prepare('SELECT 1 FROM peers WHERE address=?').get(target)) throw new Error('Unknown recipient. Register the target session with Room first.');
        if (info?.peer_a && ![info.peer_a, info.peer_b].includes(target)) throw new Error('Cannot forward a private channel to another participant.');
      }
      this.#create(channel, direct ? [sender, direct] : null);
      this.#insert(channel, id, sender, body, new Date().toISOString(), replySeq, noWake, names, batchItems, targetSpec, unmatched);
      if (selector) db.prepare('INSERT INTO room_project_dms(post_id,selector) VALUES(?,?)').run(id, selector);
      for (const target of targets) {
        const messageId = direct ? id : 'wake-' + digest([id, target]);
        const quietHere = (noWake && !target.startsWith('lan:')) || target === sender;
        const linkedParent = parent?.sender === target && db.prepare(`SELECT m.id FROM room_notifications n
          JOIN messages m ON m.id=n.message_id WHERE n.post_id=? AND m.recipient=?`).get(parent.id,sender);
        db.prepare('INSERT INTO messages(id,sender,recipient,body,reply_to,delivery) VALUES(?,?,?,?,?,?)')
          .run(messageId, sender, target, body, parentId ?? linkedParent?.id ?? null, quietHere ? 'skipped' : parked ? 'parked' : 'stored');
        db.prepare('INSERT INTO room_notifications VALUES(?,?)').run(messageId, id);
        if (notifyWhenIdle && !parked && target !== sender && !target.startsWith('lan:')) this.#arm(target, messageId);
      }
      if (parent && parent.sender !== sender) {
        const current = this.#cursor(channel);
        if (!db.prepare('SELECT 1 FROM room_posts WHERE channel=? AND seq>? AND seq<? AND sender!=? LIMIT 1')
          .get(channel, current, parent.seq, sender)) this.#advance(channel, parent.seq);
      }
      return db.prepare('SELECT * FROM room_posts WHERE id=?').get(id);
    }, authorizeStore && (() => authorizeStore(replay)));
    try {
      const targets = db.prepare(`SELECT m.* FROM room_notifications n JOIN messages m ON m.id=n.message_id
        WHERE n.post_id=? ORDER BY m.rowid`);
      const getTargets = () => targets.all(id).map(m => ({
        ...m, channel: stored.channel, seq: stored.seq, reply_to_seq: stored.reply_seq,
      }));
      if (!replay || (!authorizeStore && !projectReplay)) {
        for (const m of getTargets()) {
          if (m.delivery === 'stored') await this.#dispatch(m, { noWake });
        }
      }
      const deliveries = getTargets();
      const states = deliveries.map(m => m.delivery);
      const unmatched = JSON.parse(stored.unmatched);
      if (unmatched.length && !noWake) states.push('failed');
      const idle = notifyWhenIdle ? deliveries.filter(m => m.delivery !== 'parked' && m.recipient !== sender && !m.recipient.startsWith('lan:'))
        .map(m => ({ target:m.recipient, cause:m.id, status:'requested' })) : null;
      return { ...this.#view(stored, deliveries), stored: true, deliveries, unmatched, wake: outcome(states, noWake), ...(idle ? {idle} : {}) };
    } catch (cause) {
      const error = new Error('Message is stored. Inspect its delivery state before retrying.', { cause });
      Object.assign(error, { stored: true, channel: stored.channel, seq: stored.seq, id: stored.id, wake:'unknown', exit:3 });
      throw error;
    }
  }

  #view(post, targets) {
    const self = post.sender === this.#actor;
    const delivery = targets.map(row => ({ to: row.recipient, status: row.delivery, ...(row.detail ? { detail: row.detail } : {}) }));
    return { v: 1, id: post.id, channel: post.channel, seq: post.seq, ts: post.ts, from: post.sender,
      body: post.body, mentions: JSON.parse(post.names), self, ...(delivery.length ? { delivery } : {}),
      ...(post.reply_seq === null ? {} : { reply_to: post.reply_seq }) };
  }

  #cursor(channel) {
    return this.#db.prepare('SELECT seq FROM room_cursors WHERE channel=? AND consumer=?').get(channel, this.#actor)?.seq ?? 0;
  }

  #advance(channel, seq) {
    this.#db.prepare(`INSERT INTO room_cursors VALUES(?,?,?) ON CONFLICT(channel,consumer)
      DO UPDATE SET seq=MAX(seq,excluded.seq)`).run(channel, this.#actor, seq);
  }

  read(channel, {since, peek = false} = {}) {
    this.#channel(channel);
    const start = since === undefined ? this.#cursor(channel) : sequence(since, 0);
    const rows = this.#db.prepare('SELECT * FROM room_posts WHERE channel=? AND seq>? ORDER BY seq').all(channel, start);
    const deliveries = new Map();
    if (rows.some(post => post.sender === this.#actor)) {
      const receipts = this.#db.prepare(`SELECT p.id, m.recipient, m.delivery, m.detail FROM room_posts p
        JOIN room_notifications n ON n.post_id=p.id JOIN messages m ON m.id=n.message_id
        WHERE p.channel=? AND p.seq>? AND p.seq<=? AND p.sender=? ORDER BY m.rowid`)
        .all(channel, start, rows.at(-1).seq, this.#actor);
      for (const receipt of receipts) {
        if (!deliveries.has(receipt.id)) deliveries.set(receipt.id, []);
        deliveries.get(receipt.id).push(receipt);
      }
    }
    const history = rows.map(post => this.#view(post, deliveries.get(post.id) ?? []));
    if (!peek && this.#actor && rows.length) this.#advance(channel, rows.at(-1).seq);
    return history;
  }

  async *watch(channel, {intervalMs = 500, signal, since} = {}) {
    this.#channel(channel);
    const interval = sequence(intervalMs, 50);
    let seq = since === undefined ? this.#db.prepare('SELECT COALESCE(MAX(seq),0) seq FROM room_posts WHERE channel=?').get(channel).seq
      : sequence(since, 0);
    while (!signal?.aborted) {
      for (const row of this.read(channel, {since: seq, peek: true})) {
        if (signal?.aborted) return;
        seq = row.seq;
        yield row;
      }
      try { await delay(interval, undefined, { signal }); }
      catch (error) { if (signal?.aborted) return; throw error; }
    }
  }

  stats(channel) {
    if (channel !== undefined) this.#channel(channel);
    const states = () => ({ accepted: 0, deferred: 0, parked: 0, failed: 0, unknown: 0, skipped: 0, none: 0 });
    const outcomes = states(), deliveryOutcomes = states();
    const stats = { v: 1, scope: channel ?? 'all', messages: 0, deliveryAttempts: 0, outcomes, deliveryOutcomes,
      batchedMessages: 0, batchItems: 0, coalescedMessages: 0, coalescedDeliveries: 0 };
    const scope = channel === undefined ? '' : 'p.channel=? AND ';
    const params = channel === undefined ? [this.#actor] : [channel, this.#actor];
    const events = this.#db.prepare(`
      SELECT p.quiet,p.batch_items,p.unmatched,
        json_group_array(m.delivery) FILTER (WHERE m.delivery IS NOT NULL) statuses
      FROM room_posts p JOIN room_channels c ON c.channel=p.channel
      LEFT JOIN room_notifications n ON n.post_id=p.id LEFT JOIN messages m ON m.id=n.message_id
      WHERE ${scope}(c.peer_a IS NULL OR ? IN (c.peer_a,c.peer_b)) GROUP BY p.rowid
    `).iterate(...params);
    for (const event of events) {
      const statuses = JSON.parse(event.statuses);
      for (const delivery of statuses) {
        if (delivery !== 'skipped') {
          stats.deliveryAttempts++;
          deliveryOutcomes[wakeState(delivery)]++;
        }
      }
      stats.messages++;
      if (!event.quiet && JSON.parse(event.unmatched).length) statuses.push('failed');
      outcomes[wakeState(outcome(statuses, event.quiet))]++;
      if (event.batch_items > 1) {
        stats.batchedMessages++;
        stats.batchItems += event.batch_items;
      }
    }
    if (this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='room_coalesced'").get()) {
      const combined = this.#db.prepare(`
        SELECT count(*) coalescedDeliveries, coalesce(sum(b.item_count),0) coalescedMessages FROM room_coalesced b
        JOIN room_notifications n ON n.message_id=b.head_id JOIN room_posts p ON p.id=n.post_id
        JOIN room_channels c ON c.channel=p.channel
        WHERE ${scope}(c.peer_a IS NULL OR ? IN (c.peer_a,c.peer_b))`).get(...params);
      Object.assign(stats, combined);
    }
    return { ...stats, explicitBatchSavedRequests: stats.batchItems - stats.batchedMessages,
      wakeRequestedMessages: stats.messages - outcomes.skipped - outcomes.none };
  }

  inbox({preview = false} = {}) {
    const actor = this.#self();
    return this.#db.prepare(`
      WITH unread AS (
        SELECT p.channel, count(*) unread, max(p.seq) lastSeq
        FROM room_posts p JOIN room_channels c ON c.channel=p.channel
        LEFT JOIN room_cursors u ON u.channel=p.channel AND u.consumer=?
        WHERE p.sender!=? AND p.seq>COALESCE(u.seq,0)
        AND NOT EXISTS (
          SELECT 1 FROM room_notifications n JOIN messages m ON m.id=n.message_id
          WHERE n.post_id=p.id AND m.recipient=? AND m.delivery='skipped' AND m.detail=?)
        AND (c.peer_a IS NULL OR ? IN (c.peer_a,c.peer_b))
        AND (u.seq IS NOT NULL OR ? IN (c.peer_a,c.peer_b) OR EXISTS (
          SELECT 1 FROM room_notifications n JOIN messages m ON m.id=n.message_id
          WHERE n.post_id=p.id AND m.recipient=?))
        GROUP BY p.channel
      ) SELECT u.channel, u.unread, u.lastSeq, p.sender lastFrom, p.ts lastAt
        ${preview ? `, CASE WHEN length(p.body) > 80 THEN substr(p.body,1,80) || '…' ELSE p.body END AS preview,
          (SELECT m.id FROM room_notifications n JOIN messages m ON m.id=n.message_id
           WHERE n.post_id=p.id AND m.recipient=?) AS messageId` : ''}
        FROM unread u JOIN room_posts p ON p.channel=u.channel AND p.seq=u.lastSeq
        ORDER BY lastAt DESC,u.lastSeq DESC,u.channel
    `).all(actor,actor,actor,waitedReplyDetail,actor,actor,actor,...(preview ? [actor] : []));
  }
}
