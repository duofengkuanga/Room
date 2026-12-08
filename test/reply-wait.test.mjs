import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Room } from '../lib/room.mjs';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));
const thread = '12345678-aaaa-4bbb-8ddd-123456789abc';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'room-wait-'));
  const log = join(home, 'calls');
  const binary = join(home, 'codex');
  const saved = { CODEX_THREAD_ID: process.env.CODEX_THREAD_ID, ROOM_CODEX_BIN: process.env.ROOM_CODEX_BIN };
  process.env.CODEX_THREAD_ID = thread;
  process.env.ROOM_CODEX_BIN = binary;
  writeFileSync(binary, [
    '#!/bin/sh',
    'if [ "$*" = "app-server daemon version" ]; then echo \'{"status":"stopped"}\'; exit 0; fi',
    '[ "$1" = queue ] || exit 1',
    'if [ "$2" = --help ]; then echo "--thread --message --resume"; exit 0; fi',
    'echo queued >> "$(dirname "$0")/calls"',
  ].join('\n'), {mode: 0o700});
  const owner = new Room('codex:' + thread, home);
  const peer = new Room('sample:reviewer', home);
  const call = async (...args) => (await run(process.execPath, [cli, ...args], {
    env: { ...process.env, ROOM_SESSION: owner.session, ROOM_HOME: home },
  })).stdout.trim();
  t.after(() => {
    owner.close();
    peer.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, {recursive: true, force: true});
  });
  return { owner, peer, call, log };
}

test('direct wait claims only its matching reply before wake and keeps earlier unread mail', async t => {
  const {owner, peer, log} = fixture(t);
  await peer.send(owner.session, 'unrelated', 'earlier', {noWake: true});
  await owner.dm(peer.session, 'work', 'req');
  const pending = owner.waitReply('req', {timeoutMs: 3000});
  const answer = () => peer.reply('req', 'answer', 'result');
  const [claimed, sent, duplicate] = await Promise.all([pending, answer(), answer()]);
  assert.equal(claimed.status, 'claimed');
  assert.equal(claimed.message.body, 'answer');
  assert.equal(claimed.message.reply_to, 'req');
  assert.equal(sent.delivery, 'skipped');
  assert.deepEqual(duplicate, sent);
  assert.deepEqual(await answer(), sent);
  assert.deepEqual(await owner.waitReply('req'), {status: 'already_claimed', requestId: 'req', id: 'result'});
  const [thread] = owner.channels.inbox({preview:true});
  assert.equal(thread.unread, 1);
  assert.equal(thread.messageId, 'earlier');
  assert.equal(owner.read('result').body, 'answer');
  assert.equal(existsSync(log), false);
});

test('timeout and ordinary inbox/read leave one queue fallback, with no duplicate body on a later wait', async t => {
  const {owner, peer, log, call} = fixture(t);
  await owner.dm(peer.session, 'work', 'req');
  assert.deepEqual(JSON.parse(await call('wait', 'req', '--timeout-ms', '1', '--json')), {status: 'timeout', requestId: 'req'});
  const pending = peer.reply('req', 'answer', 'result');
  assert.equal(owner.inbox()[0].body, 'answer');
  assert.equal(owner.read('result').body, 'answer');
  assert.equal((await pending).delivery, 'queued');
  assert.equal((await peer.reply('req', 'answer', 'result')).delivery, 'queued');
  assert.deepEqual(JSON.parse(await call('wait', 'req', '--json')), {status: 'queued', requestId: 'req', id: 'result'});
  assert.equal(readFileSync(log, 'utf8'), 'queued\n');
});

test('an idle subscription keeps the notice without replaying a claimed reply', async t => {
  const {owner, peer} = fixture(t);
  await owner.dm(peer.session, 'work', 'req', {notifyWhenIdle: true});
  const wait = owner.waitReply('req', {timeoutMs: 3000});
  await peer.reply('req', 'already collected', 'result');
  assert.equal((await wait).status, 'claimed');
  await peer.catalog.activity('idle', undefined, null, {id: 'req', text: 'same evidence'});
  const notices = owner.inbox().filter(row => row.body.startsWith('[Room idle notice]'));
  assert.equal(notices.length, 1);
  assert.match(notices[0].body, /关联回信 ID: result/);
  assert.doesNotMatch(notices[0].body, /already collected|same evidence/);
});

test('concurrent CLI waiters cannot both consume a deferred reply or leave an idle wake', async t => {
  const {owner, peer, call, log} = fixture(t);
  await owner.dm(peer.session, 'work', 'req');
  await owner.catalog.activity('busy');
  assert.equal((await peer.reply('req', 'answer', 'result')).delivery, 'deferred');
  const wait = async () => JSON.parse(await call('wait', 'req', '--timeout-ms', '0', '--json'));
  const results = await Promise.all([wait(), wait()]);
  assert.deepEqual(results.map(r => r.status).sort(), ['already_claimed', 'claimed']);
  assert.equal(results.find(r => r.status === 'claimed').message.body, 'answer');
  assert.doesNotMatch(JSON.stringify(results.find(r => r.status === 'already_claimed')), /answer/);
  assert.match(await call('wait', 'req', '--human'), /已领取过/);
  await owner.catalog.activity('idle');
  assert.equal(existsSync(log), false);
  assert.deepEqual(owner.channels.inbox(), []);
});

test('wait rejects unrelated requests and never reclaims attempted host deliveries', async t => {
  const {owner, peer, call} = fixture(t);
  await peer.send(owner.session, 'other request', 'incoming', {noWake: true});
  await assert.rejects(owner.waitReply('incoming'), /sent by this session/);
  await assert.rejects(peer.waitReply('incoming'), /Codex session/);
  await owner.dm(peer.session, 'work', 'req');
  await assert.rejects(call('wait', 'req', '--timeout-ms', '-1'));
  assert.match(await call('help', 'wait'), /--timeout-ms/);
  await peer.reply('req', 'answer', 'result', {noWake: true});
  for (const status of ['skipped', 'submitted', 'unknown']) {
    owner.catalog.db.prepare("UPDATE messages SET delivery=? WHERE id='result'").run(status);
    assert.deepEqual(await owner.waitReply('req'), {status, requestId: 'req', id: 'result'});
  }
});
