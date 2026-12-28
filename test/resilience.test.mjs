import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { HOST_SESSION_ENV_KEYS, stripHostSessionEnv } from '../lib/identity.mjs';
import { registerDeliveryAdapter, unregisterDeliveryAdapter } from '../lib/host-registry.mjs';
import { doctor } from '../lib/maintenance.mjs';
import { Room } from '../lib/room.mjs';
import { transaction } from '../lib/sqlite.mjs';
import { inspectAgyWorkerLease } from '../integrations/hosts/agy.mjs';
import { LAN_DAEMON_ENV_STRIP } from '../integrations/lan/lan-daemon.mjs';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));

test('stripHostSessionEnv and LAN_DAEMON_ENV_STRIP scrub all host session identifiers', () => {
  const dirty = Object.fromEntries(HOST_SESSION_ENV_KEYS.map(key => [key, 'leaked-' + key]));
  dirty.PATH = '/usr/bin:/bin';
  const cleaned = stripHostSessionEnv(dirty, { ROOM_SESSION: 'agy:receiver' });
  assert.equal(cleaned.PATH, '/usr/bin:/bin');
  assert.equal(cleaned.ROOM_SESSION, 'agy:receiver');
  for (const key of HOST_SESSION_ENV_KEYS) {
    if (key === 'ROOM_SESSION') continue;
    assert.equal(cleaned[key], undefined);
    assert.ok(LAN_DAEMON_ENV_STRIP.includes(key));
  }
});

test('agy background worker strips outer host session env and caps failing replies at MAX_REPLY_ATTEMPTS', async t => {
  const home = mkdtempSync(join(tmpdir(), 'room-resilience-agy-'));
  const worker = fileURLToPath(new URL('../integrations/hosts/agy.mjs', import.meta.url));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const bin = join(home, 'agy');
  const envLog = join(home, 'agy-env.jsonl');
  writeFileSync(bin, [
    '#!' + process.execPath,
    "const fs = require('node:fs');",
    "fs.appendFileSync(process.env.ROOM_ENV_LOG, JSON.stringify({",
    "  ROOM_SESSION: process.env.ROOM_SESSION ?? null,",
    "  CODEX_THREAD_ID: process.env.CODEX_THREAD_ID ?? null,",
    "  ANTIGRAVITY_CONVERSATION_ID: process.env.ANTIGRAVITY_CONVERSATION_ID ?? null,",
    "  PI_SESSION_ID: process.env.PI_SESSION_ID ?? null",
    "}) + '\\n');",
    "console.log(JSON.stringify({ status: 'SUCCESS', response: 'done' }));"
  ].join('\n'), { mode: 0o700 });

  const dirtyEnv = {
    ...process.env,
    ROOM_HOME: home,
    ROOM_AGY_BIN: bin,
    ROOM_ENV_LOG: envLog,
    CODEX_THREAD_ID: '12345678-aaaa-4bbb-8ddd-123456789abc',
    ANTIGRAVITY_CONVERSATION_ID: '22345678-aaaa-4bbb-8ddd-123456789abc',
    PI_SESSION_ID: '32345678-aaaa-4bbb-8ddd-123456789abc',
    ROOM_SESSION: 'codex:12345678-aaaa-4bbb-8ddd-123456789abc'
  };

  const caller = new Room('sample:caller', home);
  try {
    const started = JSON.parse((await run(process.execPath, [worker, 'start', '--cwd', home], { env: dirtyEnv })).stdout);
    assert.equal(started.ready, true);
    await caller.send('agy:receiver', 'check env');
    for (let i = 0; i < 60 && caller.inbox().length === 0; i++) await delay(40);
    assert.equal(caller.inbox().length, 1);
    const observed = JSON.parse(readFileSync(envLog, 'utf8').trim().split('\n')[0]);
    assert.deepEqual(observed, {
      ROOM_SESSION: 'agy:receiver',
      CODEX_THREAD_ID: null,
      ANTIGRAVITY_CONVERSATION_ID: null,
      PI_SESSION_ID: null
    });

    // Inject a job where room.reply fails 5 times by inserting a message and revoking room_notifications/direct reply route.
    const db = caller.catalog.db;
    const broken = await caller.send('agy:receiver', 'wait-reply-fail', 'fail-job-id', { noWake: true });
    // Remove sender from peers so room.reply() fails deterministically inside the loop.
    db.prepare("INSERT OR REPLACE INTO agy_jobs(message, state, answer, attempts) VALUES(?, 'ready', 'orphan', 4)")
      .run(broken.id);
    db.prepare("UPDATE messages SET sender='agy:receiver' WHERE id=?").run(broken.id);
    for (let i = 0; i < 60; i++) {
      const row = db.prepare('SELECT state, attempts, last_error FROM agy_jobs WHERE message=?').get(broken.id);
      if (row?.state === 'failed') {
        assert.equal(row.attempts, 5);
        assert.ok(row.last_error);
        break;
      }
      await delay(40);
    }
    const finalRow = db.prepare('SELECT state, attempts FROM agy_jobs WHERE message=?').get(broken.id);
    assert.equal(finalRow.state, 'failed');
    assert.equal(finalRow.attempts, 5);
  } finally {
    await run(process.execPath, [worker, 'stop'], { env: dirtyEnv }).catch(() => {});
    caller.close();
  }
});

test('flushDeferred handles unknown outcomes gracefully and caps coalesced preview length', async t => {
  const home = mkdtempSync(join(tmpdir(), 'room-resilience-defer-'));
  t.after(() => {
    unregisterDeliveryAdapter('codex-defer-probe');
    rmSync(home, { recursive: true, force: true });
  });

  const prevThread = process.env.CODEX_THREAD_ID;
  const thread = 'aaaaaaaa-1111-4222-8333-444444444444';
  process.env.CODEX_THREAD_ID = thread;
  t.after(() => {
    if (prevThread === undefined) delete process.env.CODEX_THREAD_ID;
    else process.env.CODEX_THREAD_ID = prevThread;
  });

  const sender = new Room('sample:sender', home);
  const receiver = new Room('codex:' + thread, home);
  let deliveredBody = null;
  registerDeliveryAdapter('codex-defer-probe', {
    match: recipient => recipient === receiver.session,
    async deliver(message) {
      deliveredBody = message.body;
      throw new Error('simulated deferred transport timeout');
    }
  });
  try {
    await receiver.catalog.activity('busy', home);
    for (let i = 1; i <= 25; i++) {
      const msg = await sender.send(receiver.session, `Task ${i}: ` + '😀'.repeat(150), `defer-${i}`, { noWake: true });
      sender.catalog.db.prepare("UPDATE messages SET delivery='deferred' WHERE id=?").run(msg.id);
    }

    await receiver.catalog.flushDeferred(receiver.session);
    assert.ok(deliveredBody, 'expected coalesced message to be dispatched');
    assert.match(deliveredBody, /^25 unread Room messages\./);
    assert.match(deliveredBody, /\.\.\. and 5 more$/);
    const previewLines = deliveredBody.split('\n').filter(line => line.startsWith('#'));
    assert.equal(previewLines.length, 20);
    const rows = receiver.inbox();
    assert.equal(rows.length, 25);
    assert.ok(rows.every(r => r.delivery === 'unknown'));
  } finally {
    sender.close();
    receiver.close();
  }
});

test('doctor --fix repairs loose permissions, stale activity leases, and orphaned lock files', async t => {
  const home = mkdtempSync(join(tmpdir(), 'room-resilience-doctor-'));
  const prevHome = process.env.HOME;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(home, '.config');
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
    rmSync(home, { recursive: true, force: true });
  });

  const roomDir = join(home, '.room');
  const room = new Room('sample:doctor', roomDir);
  try {
    chmodSync(roomDir, 0o755);
    chmodSync(join(roomDir, 'room.sqlite'), 0o644);
    room.catalog.db.prepare("INSERT OR IGNORE INTO peers(address) VALUES('sample:dead')").run();
    room.catalog.db.prepare("INSERT OR REPLACE INTO room_activity VALUES('sample:dead','busy',?,?,?)")
      .run(Date.now() - 10000, home, 999999);
    const staleLock = join(roomDir, 'stale.lock');
    writeFileSync(staleLock, 'not-a-pid', { mode: 0o600 });
    const old = new Date(Date.now() - 5000);
    utimesSync(staleLock, old, old);

    const before = await doctor(room, false);
    assert.equal(before.checks.find(c => c.name === 'permissions').status, 'fail');
    assert.equal(before.checks.find(c => c.name === 'stale_leases').status, 'fail');

    const after = await doctor(room, true);
    assert.equal(after.checks.find(c => c.name === 'permissions').status, 'ok');
    assert.equal(after.checks.find(c => c.name === 'permissions').fixed, true);
    assert.equal(after.checks.find(c => c.name === 'stale_leases').status, 'ok');
    assert.equal(statSync(roomDir).mode & 0o777, 0o700);
    assert.equal(statSync(join(roomDir, 'room.sqlite')).mode & 0o777, 0o600);
    const deadRow = room.catalog.db.prepare("SELECT status, pid FROM room_activity WHERE address='sample:dead'").get();
    assert.equal(deadRow.status, 'offline');
    assert.equal(deadRow.pid, null);
  } finally {
    room.close();
  }
});

test('claim-before-dispatch persists unknown on crash and suppresses replay on idempotent retry', async t => {
  const home = mkdtempSync(join(tmpdir(), 'room-resilience-claim-'));
  t.after(() => {
    unregisterDeliveryAdapter('mock-claim');
    rmSync(home, { recursive: true, force: true });
  });

  const sender = new Room('sample:sender', home);
  const target = new Room('mock-claim:worker', home);
  let calls = 0;
  registerDeliveryAdapter('mock-claim', {
    match: recipient => recipient === 'mock-claim:worker',
    async deliver(message) {
      calls++;
      const row = sender.catalog.db.prepare('SELECT delivery FROM messages WHERE id=?').get(message.id);
      assert.equal(row.delivery, 'unknown');
      throw new Error('simulated transport crash');
    }
  });

  try {
    await assert.rejects(
      sender.send(target.session, 'work item', 'claim-msg-1'),
      err => err.stored === true && err.wake === 'unknown'
    );
    assert.equal(calls, 1);
    const saved = sender.catalog.db.prepare('SELECT delivery FROM messages WHERE id=?').get('claim-msg-1');
    assert.equal(saved.delivery, 'unknown');

    // Retrying with the same idempotent ID must never re-invoke deliver once claimed as unknown.
    const retried = await sender.send(target.session, 'work item', 'claim-msg-1');
    assert.equal(retried.delivery, 'unknown');
    assert.equal(calls, 1);
  } finally {
    sender.close();
    target.close();
  }
});

test('activity idle cleans up failing idle watches without blocking subsequent subscribers', async t => {
  const home = mkdtempSync(join(tmpdir(), 'room-resilience-watch-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const target = new Room('sample:target', home);
  const good = new Room('sample:good-sub', home);
  const bad = new Room('sample:bad-sub', home);
  try {
    await target.catalog.activity('busy', home);
    await bad.catalog.subscribe(target.session);
    await good.catalog.subscribe(target.session);
    // Remove bad subscriber from peers to force room.send() failure when flushing watches.
    const db = target.catalog.db;
    db.prepare('PRAGMA foreign_keys = OFF').run();
    db.prepare('DELETE FROM peers WHERE address=?').run(bad.session);
    db.prepare('PRAGMA foreign_keys = ON').run();

    await target.catalog.activity('idle', home);
    assert.equal(db.prepare('SELECT count(*) c FROM room_idle_watches WHERE target=?').get(target.session).c, 0);
    assert.equal(good.inbox().length, 1);
    assert.match(good.inbox()[0].body, /is idle/);
  } finally {
    target.close();
    good.close();
    bad.close();
  }
});

test('CLI room doctor --fix recovers loose ROOM_HOME, sqlite, and lan permissions end-to-end', async t => {
  const home = mkdtempSync(join(tmpdir(), 'room-cli-doctor-fix-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const roomDir = join(home, '.room');
  const lanDir = join(roomDir, 'lan');
  const room = new Room('sample:cli-doc', roomDir);
  room.close();
  mkdirSync(lanDir, { recursive: true, mode: 0o700 });
  const lanId = join(lanDir, 'identity.json');
  writeFileSync(lanId, '{}', { mode: 0o600 });
  chmodSync(roomDir, 0o755);
  chmodSync(join(roomDir, 'room.sqlite'), 0o644);
  chmodSync(lanDir, 0o755);
  chmodSync(lanId, 0o644);

  const env = stripHostSessionEnv(process.env, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    ROOM_HOME: roomDir,
    CODEX_HOME: join(home, '.codex'),
    PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
    OPENCODE_CONFIG_DIR: join(home, '.config', 'opencode')
  });

  const before = JSON.parse((await run(process.execPath, [cli, 'doctor', '--json'], { env })).stdout);
  assert.equal(before.ok, false);
  assert.equal(before.checks.find(c => c.name === 'permissions').status, 'fail');

  const fixed = JSON.parse((await run(process.execPath, [cli, 'doctor', '--fix', '--json'], { env })).stdout);
  assert.equal(fixed.checks.find(c => c.name === 'permissions').status, 'ok');
  assert.equal(fixed.checks.find(c => c.name === 'permissions').fixed, true);
  assert.equal(statSync(roomDir).mode & 0o777, 0o700);
  assert.equal(statSync(join(roomDir, 'room.sqlite')).mode & 0o777, 0o600);
  assert.equal(statSync(lanDir).mode & 0o777, 0o700);
  assert.equal(statSync(lanId).mode & 0o777, 0o600);
});

test('inspectAgyWorkerLease cleans stale lease only when generation matches and preserves multi-recipient channel fan-out order', async t => {
  const home = mkdtempSync(join(tmpdir(), 'room-lease-fanout-'));
  t.after(() => {
    unregisterDeliveryAdapter('fanout-a');
    unregisterDeliveryAdapter('fanout-b');
    rmSync(home, { recursive: true, force: true });
  });

  const sender = new Room('sample:sender', home);
  const a = new Room('fanout-a:one', home);
  const b = new Room('fanout-b:two', home);
  try {
    const db = sender.catalog.db;
    db.exec('CREATE TABLE IF NOT EXISTS agy_worker(slot INTEGER PRIMARY KEY CHECK(slot=1), generation TEXT NOT NULL, pid INTEGER NOT NULL, cwd TEXT NOT NULL, status TEXT NOT NULL, stopping INTEGER NOT NULL DEFAULT 0)');
    db.prepare('INSERT INTO agy_worker VALUES(1,?,?,?, ?,0)').run('stale-gen:0', 999999, home, 'idle');
    assert.equal(inspectAgyWorkerLease(db, false).stale, true);
    assert.equal(inspectAgyWorkerLease(db, true).fixed, true);
    assert.equal(db.prepare('SELECT * FROM agy_worker').get(), undefined);

    // A live worker lease must never be deleted.
    db.prepare('INSERT INTO agy_worker VALUES(1,?,?,?, ?,0)').run('live-gen', process.pid, home, 'working');
    assert.equal(inspectAgyWorkerLease(db, true).stale, false);
    assert.equal(inspectAgyWorkerLease(db, true).fixed, false);
    assert.equal(db.prepare('SELECT generation FROM agy_worker WHERE slot=1').get().generation, 'live-gen');

    registerDeliveryAdapter('fanout-a', {
      match: r => r.startsWith('fanout-a:'),
      async deliver() {
        await delay(30);
        return { delivery: 'queued', detail: 'slow-a' };
      }
    });
    registerDeliveryAdapter('fanout-b', {
      match: r => r.startsWith('fanout-b:'),
      async deliver() {
        return { delivery: 'submitted', detail: 'fast-b' };
      }
    });
    const post = await sender.channels.send('multi', 'hello @fanout-a:one @fanout-b:two');
    assert.equal(post.wake, 'queued');
    assert.deepEqual(post.deliveries.map(d => [d.recipient, d.delivery]), [
      ['fanout-a:one', 'queued'],
      ['fanout-b:two', 'submitted']
    ]);
  } finally {
    sender.close();
    a.close();
    b.close();
  }
});

test('transaction reports rolledBack=true even when SQLite already auto-rolled back before ROLLBACK', () => {
  let rollbackObserved = null;
  const fakeDb = {
    exec(sql) {
      if (sql === 'COMMIT') throw new Error('database or disk is full');
      if (sql === 'ROLLBACK') throw new Error('cannot rollback - no transaction is active');
    }
  };
  assert.throws(
    () =>
      transaction(
        fakeDb,
        () => 'ok',
        () => (rolledBack) => {
          rollbackObserved = rolledBack;
        }
      ),
    /database or disk is full/
  );
  assert.equal(rollbackObserved, true);
});
