import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync, transaction } from './sqlite.mjs';
import { address, assertAllowedRuntime, ownedAddress } from './identity.mjs';
import { nativeDelivery } from './delivery.mjs';
import { registerHostEndpoint } from './host-registry.mjs';
import { Catalog, peerAddress, projectSelector } from './catalog.mjs';
import { Channels, waitedReplyDetail } from './channels.mjs';
import { activeCodexTurn, prepareCodexTurns, reportCodexTurn } from './codex-turn.mjs';

function privateDatabase(home) {
  if (!isAbsolute(home)) throw new Error('ROOM_HOME must be an absolute directory.');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const dir = lstatSync(home);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o022) !== 0) {
    throw new Error('ROOM_HOME must be a directory controlled by the current user.');
  }
  const path = join(home, 'room.sqlite');
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o077) !== 0) {
      throw new Error('Room needs a private database file owned by the current user.');
    }
  } finally {
    closeSync(fd);
  }
  return new DatabaseSync(path);
}

export class Room {
  #db;
  #session;
  #home;
  #catalog;
  #channels;

  constructor(session, home = process.env.ROOM_HOME || join(homedir(), '.room')) {
    assertAllowedRuntime();
    this.#session = session == null ? null : ownedAddress(session);
    this.#home = home;
    this.#db = privateDatabase(home);
    try {
      this.#db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS peers (address TEXT PRIMARY KEY NOT NULL);
        CREATE TABLE IF NOT EXISTS room_enrolled_sessions (
          address TEXT PRIMARY KEY NOT NULL REFERENCES peers(address)
        );
        CREATE TABLE IF NOT EXISTS room_offline_reservations (
          address TEXT PRIMARY KEY NOT NULL REFERENCES peers(address)
        );
        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY NOT NULL,
          sender TEXT NOT NULL REFERENCES peers(address),
          recipient TEXT NOT NULL REFERENCES peers(address),
          reply_to TEXT REFERENCES messages(id),
          body TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          delivery TEXT NOT NULL DEFAULT 'stored',
          detail TEXT
        );
        CREATE INDEX IF NOT EXISTS mailbox ON messages(recipient, delivery);
        CREATE INDEX IF NOT EXISTS room_replies ON messages(reply_to) WHERE reply_to IS NOT NULL;
      `);
      if (this.#session) {
        transaction(this.#db, () => {
          this.#session = peerAddress(this.#db, this.#session);
          this.#db.prepare('INSERT OR IGNORE INTO peers(address) VALUES (?)').run(this.#session);
          // Discovery can report a known peer, but only its own enrollment releases an offline reservation.
          if (!this.#session.startsWith('lan:')) {
            this.#db.prepare('INSERT OR IGNORE INTO room_enrolled_sessions(address) VALUES (?)').run(this.#session);
          }
          this.#db.prepare('DELETE FROM room_offline_reservations WHERE address=?').run(this.#session);
        });
        try {
          registerHostEndpoint(this.#session, this.#home, process.env, process.cwd());
        } catch {}
      }
      this.#catalog = new Catalog(this.#db, this);
      prepareCodexTurns(this.#db);
      this.#channels = new Channels(this.#db, this.#session,
        (message, options) => this.#dispatch(message, options), input => this.#catalog.resolve(input),
        (target, cause) => this.#catalog.armDuringCommit(target, cause));
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() { this.#db.close(); }

  get home() { return this.#home; }
  get catalog() { return this.#catalog; }
  get channels() { return this.#channels; }

  get session() {
    if (!this.#session) throw new Error('Set ROOM_SESSION=host:session-id in this agent session.');
    return this.#session;
  }

  peers() {
    return this.#db.prepare(`SELECT address FROM peers p WHERE NOT EXISTS
      (SELECT 1 FROM room_offline_reservations r WHERE r.address=p.address) ORDER BY address`).all().map(row => row.address);
  }

  enrolledSessions() {
    return this.#db.prepare('SELECT address FROM room_enrolled_sessions ORDER BY address').all().map(row => row.address);
  }

  leave(target, options) {
    return this.#catalog.leave(target, options);
  }

  sentMessage(id) {
    return this.#db.prepare(`
      SELECT m.*,p.channel,p.seq,p.quiet,p.batch_items
      FROM messages m JOIN room_notifications n ON n.message_id=m.id JOIN room_posts p ON p.id=n.post_id
      WHERE m.id=? AND m.sender=?
    `).get(id,this.session);
  }

  hasMessageRoute(id, sender, recipient) {
    return Boolean(this.#db.prepare('SELECT 1 FROM messages WHERE id=? AND sender=? AND recipient=?')
      .get(id,sender,recipient));
  }

  inbox() {
    return this.#db.prepare(`
      SELECT m.*, p.channel, p.seq, p.reply_seq AS reply_to_seq FROM messages m
      LEFT JOIN room_notifications n ON n.message_id=m.id LEFT JOIN room_posts p ON p.id=n.post_id
      WHERE m.recipient=? ORDER BY m.rowid
    `).all(this.session).map(row => {
      if (row.channel !== null) return { ...row };
      // Older clients may append flat messages while this connection is open.
      delete row.channel;
      delete row.seq;
      delete row.reply_to_seq;
      return row;
    });
  }

  read(id) {
    const message = this.#db.prepare(
      'SELECT * FROM messages WHERE id = ? AND (sender = ? OR recipient = ?)'
    ).get(id, this.session, this.session);
    if (!message) throw Object.assign(new Error('Message not found in this session.'), { code: 'ROOM_MESSAGE_NOT_FOUND' });
    return this.channels.decorate(message);
  }

  send(target, body, id = randomUUID(), options = {}) {
    const recipient = this.catalog.resolve(target);
    if (!recipient) throw new Error('Unknown recipient. Register the target session with Room first.');
    return this.channels.direct(recipient, body, id, null, { ...options, parkOffline: false });
  }

  async dm(target, body, id = randomUUID(), options = {}) {
    const selector = projectSelector(target);
    const prior = selector && this.channels.savedProjectRecipient(id, selector);
    const to = prior || await this.catalog.resolveDirect(target);
    if (target.includes(':') && !target.startsWith('lan:')) return this.parkDm(to, body, id, options);
    return this.channels.direct(to, body, id, null, { ...options, selector });
  }

  parkDm(target, body, id = randomUUID(), options = {}) {
    const recipient = address(target);
    if (this.session.startsWith('lan:') || recipient.startsWith('lan:')) {
      throw new Error('Offline address reservations are only available for local sessions.');
    }
    return this.channels.direct(recipient, body, id, null, { ...options, parkOffline: true });
  }

  reply(parentId, body, id = randomUUID(), options = {}) {
    const parent = this.read(parentId);
    if (parent.recipient !== this.session) throw new Error('Only the addressed recipient can reply.');
    const link = this.channels.lookup(parentId);
    if (link && !link.peer_a) {
      return this.channels.send(link.channel, body, { ...options, id, replyTo: link.seq })
        .then(post => post.deliveries.find(m => m.recipient === parent.sender) ?? post);
    }
    return this.channels.direct(parent.sender, body, id, parent, options);
  }

  reportTurn(report) {
    return reportCodexTurn(this.#db, this.session, report);
  }

  async waitReply(requestId, { timeoutMs = 120000 } = {}) {
    const actor = this.session;
    if (!actor.startsWith('codex:')) throw new Error('room wait requires a Codex session.');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) throw new Error('Invalid waiting timeout.');
    const request = this.sentMessage(requestId);
    if (!request || request.reply_to || request.recipient === actor || !this.channels.lookup(requestId)?.peer_a) {
      throw new Error('Wait for a direct request sent by this session.');
    }
    const find = this.#db.prepare(`SELECT id, delivery, detail FROM messages
      WHERE reply_to=? AND recipient=? AND sender=?
      ORDER BY delivery IN ('stored','deferred') DESC, rowid LIMIT 1`);
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const reply = find.get(requestId, actor, request.recipient);
      if (reply) {
        if (reply.delivery !== 'stored' && reply.delivery !== 'deferred') {
          const status = reply.delivery === 'skipped' && reply.detail === waitedReplyDetail ? 'already_claimed' : reply.delivery;
          return { status, requestId, id: reply.id };
        }
        // Compete with dispatch, idle flush and other waiters for exactly this reply.
        const message = this.#db.prepare(`UPDATE messages SET delivery='skipped', detail=?
          WHERE id=? AND recipient=? AND delivery IN ('stored','deferred') RETURNING *`)
          .get(waitedReplyDetail, reply.id, actor);
        if (message) return { status: 'claimed', requestId, message: this.channels.decorate(message) };
        continue;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) return { status: 'timeout', requestId };
      await delay(Math.min(50, remaining));
    }
  }

  async #dispatch(message, options) {
    const isCodex = message.recipient.startsWith('codex:') && !options.noWake;
    // The reply is committed. Give an active wait a chance to claim it before either host path.
    if (isCodex && message.reply_to && message.channel?.startsWith('dm-')) await delay(350);
    const deliver = nativeDelivery(message.recipient);
    if (!deliver) return;
    try {
      const claim = this.#db.prepare("UPDATE messages SET delivery='unknown' WHERE id=? AND delivery='stored'");
      if (claim.run(message.id).changes) {
        const context = { ...options, home: this.home };
        if (isCodex) {
          const current = () => activeCodexTurn(this.#db, message.recipient);
          const turn = current();
          context.turn = turn;
          context.stillGranted = () => {
            const grant = current();
            return turn ? grant?.turnId === turn.turnId && grant.endpoint === turn.endpoint : !grant;
          };
          context.deferIfBusy = () => this.catalog.deferIfBusy(message);
        }
        const result = await deliver(message, context);
        if (result) this.#db.prepare('UPDATE messages SET delivery=?, detail=? WHERE id=?')
          .run(result.delivery, result.detail ?? null, message.id);
      }
    } catch (error) {
      throw new Error('Message ' + message.id + ' is stored. Inspect its delivery state before retrying.', { cause: error });
    }
  }

  hasPending() {
    return Boolean(this.#db.prepare("SELECT 1 FROM messages WHERE recipient=? AND delivery='stored' LIMIT 1").get(this.session));
  }

  take() {
    const message = this.#db.prepare(`
      UPDATE messages SET delivery = 'unknown' WHERE rowid = (
        SELECT rowid FROM messages WHERE recipient = ? AND delivery = 'stored' ORDER BY rowid LIMIT 1
      ) RETURNING *
    `).get(this.session);
    return this.channels.decorate(message) ?? null;
  }

  submitted(id, state = 'submitted') {
    if (!['queued', 'submitted'].includes(state)) throw new Error('Unknown host admission state.');
    const result = this.#db.prepare(`
      UPDATE messages SET delivery = ?
      WHERE id = ? AND recipient = ? AND delivery = 'unknown'
    `).run(state, id, this.session);
    if (!result.changes) throw new Error('No claimed message to acknowledge in this session.');
  }
}
