import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { address, assertAllowedRuntime, ownedAddress } from './identity.mjs';
import { nativeDelivery } from './delivery.mjs';

function privateDatabase(home) {
  if (!isAbsolute(home)) throw new Error('ROOM_HOME must be an absolute directory.');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const dir = lstatSync(home);
  if (!dir.isDirectory() || (process.getuid && (dir.uid !== process.getuid() || (dir.mode & 0o022) !== 0))) {
    throw new Error('ROOM_HOME must be a directory controlled by the current user.');
  }
  const path = join(home, 'room.sqlite');
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW || 0), 0o600);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || (process.getuid && (file.uid !== process.getuid() || (file.mode & 0o077) !== 0))) {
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

  constructor(session, home = process.env.ROOM_HOME || join(homedir(), '.room')) {
    assertAllowedRuntime();
    this.#session = session == null ? null : ownedAddress(session);
    this.#db = privateDatabase(home);
    try {
      this.#db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS peers (address TEXT PRIMARY KEY NOT NULL);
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
      `);
      if (this.#session) this.#db.prepare('INSERT OR IGNORE INTO peers VALUES (?)').run(this.#session);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() { this.#db.close(); }

  get session() {
    if (!this.#session) throw new Error('Set ROOM_SESSION=host:session-id in this agent session.');
    return this.#session;
  }

  peers() {
    return this.#db.prepare('SELECT address FROM peers ORDER BY address').all().map(row => row.address);
  }

  inbox() {
    return this.#db.prepare('SELECT * FROM messages WHERE recipient = ? ORDER BY rowid').all(this.session);
  }

  read(id) {
    const message = this.#db.prepare(
      'SELECT * FROM messages WHERE id = ? AND (sender = ? OR recipient = ?)'
    ).get(id, this.session, this.session);
    if (!message) throw new Error('Message not found in this session.');
    return message;
  }

  send(target, body, id = randomUUID()) {
    return this.#post(address(target), body, id, null);
  }

  reply(parentId, body, id = randomUUID()) {
    const parent = this.read(parentId);
    if (parent.recipient !== this.session) throw new Error('Only the addressed recipient can reply.');
    return this.#post(address(parent.sender), body, id, parent.id);
  }

  async #post(recipient, body, id, parentId) {
    const sender = this.session;
    if (!body || typeof body !== 'string' || !body.trim()) throw new Error('Message text is required.');
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
      throw new Error('Invalid message ID.');
    }
    if (!this.#db.prepare('SELECT 1 FROM peers WHERE address = ?').get(recipient)) {
      throw new Error('Unknown recipient. Register the target session with Room first.');
    }
    this.#db.prepare(`
      INSERT INTO messages (id, sender, recipient, body, reply_to) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING
    `).run(id, sender, recipient, body, parentId);
    const message = this.read(id);
    if (message.sender !== sender || message.recipient !== recipient || message.body !== body ||
        message.reply_to !== parentId) throw new Error('This message ID is already in use.');

    const deliver = nativeDelivery(recipient);
    if (deliver) {
      // A crash after claiming leaves the outcome unknown. Only a stored message can be dispatched.
      try {
        const claim = this.#db.prepare(`UPDATE messages SET delivery = 'unknown' WHERE id = ? AND delivery = 'stored'`);
        if (claim.run(id).changes) {
          const { delivery, detail } = await deliver(message);
          this.#db.prepare('UPDATE messages SET delivery = ?, detail = ? WHERE id = ?').run(delivery, detail, id);
        }
      } catch (error) {
        throw new Error('Message ' + id + ' is stored. Inspect its delivery state before retrying.', { cause: error });
      }
    }
    return this.read(id);
  }

  take() {
    return this.#db.prepare(`
      UPDATE messages SET delivery = 'unknown' WHERE rowid = (
        SELECT rowid FROM messages WHERE recipient = ? AND delivery = 'stored' ORDER BY rowid LIMIT 1
      ) RETURNING *
    `).get(this.session) ?? null;
  }

  submitted(id) {
    const result = this.#db.prepare(`
      UPDATE messages SET delivery = 'submitted'
      WHERE id = ? AND recipient = ? AND delivery = 'unknown'
    `).run(id, this.session);
    if (!result.changes) throw new Error('No claimed message to acknowledge in this session.');
  }
}
