import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { address, assertAllowedExecutable, assertAllowedRuntime } from '../lib/identity.mjs';
import { Room } from '../lib/room.mjs';
import { envelope } from '../lib/delivery.mjs';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));
const thread = '12345678-aaaa-4bbb-8ddd-123456789abc';

function workspace(t, closeSessions = () => {}) {
  const home = mkdtempSync(join(tmpdir(), 'room-test-'));
  t.after(() => {
    closeSessions();
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

async function command(home, session, args, extra = {}, expectedCode = 0) {
  let output;
  let code = 0;
  try {
    const result = await run(process.execPath, [cli, ...args], {
      env: { ...process.env, CODEX_THREAD_ID: '', ROOM_HOME: home, ROOM_SESSION: session, ...extra },
    });
    output = result.stdout;
  } catch (error) {
    if (error.code !== expectedCode) throw error;
    code = error.code;
    output = error.stdout;
  }
  assert.equal(code, expectedCode);
  return JSON.parse(output);
}

test('independent agents can initiate, resume and receive replies in reverse order', async t => {
  let a, b, other;
  const home = workspace(t, () => { a?.close(); b?.close(); other?.close(); });
  a = new Room('sample-a:first', home);
  b = new Room('sample-b:second', home);
  other = new Room('sample-c:third', home);
  assert.deepEqual(a.peers(), ['sample-a:first', 'sample-b:second', 'sample-c:third']);
  const one = await a.send(b.session, 'first task');
  const two = await a.send(b.session, 'second task');
  b.close();
  b = null;
  b = new Room('sample-b:second', home);
  assert.throws(() => other.read(one.id), /not found/);
  assert.throws(() => other.reply(one.id, 'wrong peer'), /not found/);
  assert.throws(() => a.reply(one.id, 'wrong direction'), /recipient/);
  await b.reply(two.id, 'second answer');
  await b.reply(one.id, 'first answer');
  const opposite = await b.send(a.session, 'new work for A');
  await a.reply(opposite.id, 'result from A');
  assert.deepEqual(a.inbox().map(m => m.reply_to), [two.id, one.id, null]);
  assert.equal(b.inbox().at(-1).reply_to, opposite.id);
  assert.deepEqual(other.inbox(), []);
});

test('concurrent CLI retries persist once and concurrent adapters claim once', async t => {
  const home = workspace(t);
  await command(home, 'other-agent:receiver', ['join']);
  const args = ['send', 'other-agent:receiver', 'a single task', '--id', 'stable-request'];
  const sends = await Promise.all(Array.from({length: 4}, () => command(home, 'worker:sender', args)));
  assert.ok(sends.every(m => m.id === 'stable-request'));
  const claims = await Promise.all(Array.from({length: 3}, () => command(home, 'other-agent:receiver', ['take'])));
  assert.equal(claims.filter(Boolean).length, 1);
  const [saved] = await command(home, 'other-agent:receiver', ['inbox']);
  assert.equal(saved.delivery, 'unknown');
  await assert.rejects(command(home, 'worker:sender',
    ['send', 'other-agent:receiver', 'different task', '--id', 'stable-request']), /already in use/);
  assert.equal((await command(home, 'other-agent:receiver', ['inbox'])).length, 1);
  await Promise.all(['second', 'third'].map(id => command(home, 'worker:sender',
    ['send', 'other-agent:receiver', id, '--id', id])));
  const next = await Promise.all([1, 2].map(() => command(home, 'other-agent:receiver', ['take'])));
  assert.deepEqual(next.map(m => m.id).sort(), ['second', 'third']);
});

test('admission excludes Claude Code and forwarding while allowing other hosts and model providers', async t => {
  const home = workspace(t);
  for (const host of ['claude', 'Claude-Code', 'CLAUDE_CODE', 'Claude Code', 'claude.exe',
    'claude-code.cmd', '@anthropic-ai/claude-code']) {
    assert.throws(() => address(host + ':x'), /excludes Claude Code/);
  }
  assert.throws(() => assertAllowedRuntime({ ROOM_VIA: 'relay,claude-code' }), /excludes Claude Code/);
  assert.throws(() => assertAllowedRuntime({ ROOM_VIA: 'relay,claude-code:session' }), /ROOM_VIA/);
  for (const binary of ['/pkg/@anthropic-ai/claude-code/cli.js', '/user/claude/versions/2',
    '/Applications/Claude Code.app/Contents/MacOS/agent', 'C:\\tools\\claude.exe']) {
    assert.throws(() => assertAllowedExecutable(binary), /excludes Claude Code/);
  }
  await assert.rejects(command(home, 'pi:legit', ['join'], { CLAUDECODE: '1' }), /excludes Claude Code/);
  await assert.rejects(command(home, 'tool:a', ['join'], { ROOM_VIA: 'claude_code,relay' }), /excludes Claude Code/);
  await assert.rejects(command(home, 'codex:' + thread, ['join']), /Codex requires|own thread/);
  const allowed = new Room('claude-desktop:separate-host', home);
  try {
    assert.throws(() => allowed.send('claude-code:blocked', 'test'), /excludes Claude Code/);
    assert.deepEqual(allowed.peers(), [allowed.session]);
  } finally { allowed.close(); }
});

test('Codex native queue reports acceptance or uncertainty and never replays either outcome', {
  skip: process.platform === 'win32',
}, async t => {
  const home = workspace(t);
  await command(home, '', ['join'], { CODEX_THREAD_ID: thread });
  const fake = join(home, 'codex');
  const log = join(home, 'calls.jsonl');
  writeFileSync(fake, [
    '#!' + process.execPath, "const fs = require('node:fs');", 'const args = process.argv.slice(2);',
    "if (args.includes('--help')) { console.log(process.env.QUEUE_HELP || '--thread --message --resume'); process.exit(0); }",
    "fs.appendFileSync(process.env.CALLS, JSON.stringify(args) + '\\n');",
    "console.error('resume warning');", 'process.exit(Number(process.env.QUEUE_EXIT));',
  ].join('\n'), { mode: 0o700 });
  for (const [code, state] of [['0', 'queued'], ['4', 'unknown']]) {
    const args = ['send', 'codex:' + thread, 'literal $(echo hello)', '--id', 'once-' + code];
    const env = { ROOM_CODEX_BIN: fake, CALLS: log, QUEUE_EXIT: code };
    for (let i = 0; i < 2; i++) {
      const msg = await command(home, 'sender:a', args, env, state === 'unknown' ? 3 : 0);
      assert.equal(msg.delivery, state);
    }
  }
  await command(home, 'sender:a', ['send', 'codex:' + thread, 'older queue'],
    { ROOM_CODEX_BIN: fake, CALLS: log, QUEUE_EXIT: '0', QUEUE_HELP: '--thread --message --resume-mode' });
  const unsupported = await command(home, 'sender:a', ['send', 'codex:' + thread, 'incompatible queue'],
    { ROOM_CODEX_BIN: fake, CALLS: log, QUEUE_EXIT: '0', QUEUE_HELP: '--thread-id --message-file' }, 2);
  assert.equal(unsupported.delivery, 'unavailable');
  const calls = readFileSync(log, 'utf8').trim().split('\n').map(s => JSON.parse(s));
  assert.equal(calls.length, 3);
  assert.ok(!calls[2].includes('--resume'));
  for (const args of calls.slice(0, 2)) {
    assert.equal(args[args.indexOf('--thread') + 1], thread);
    assert.ok(args.includes('--resume'));
    assert.ok(args[args.indexOf('--message') + 1].includes('literal $(echo hello)'));
  }
});

test('long UTF-8 messages have a bounded wake note and remain readable in full', async t => {
  const home = workspace(t);
  const a = new Room('one:a', home);
  const b = new Room('two:b', home);
  try {
    const body = '测试😀'.repeat(4000);
    const message = await a.send(b.session, body);
    assert.ok(envelope(message).includes('Full text:'));
    assert.equal(b.read(message.id).body, body);
  } finally { a.close(); b.close(); }
});

test('a Codex binary redirected to an excluded executable is never invoked', { skip: process.platform === 'win32' }, async t => {
  const home = workspace(t);
  await command(home, '', ['join'], { CODEX_THREAD_ID: thread });
  const disallowed = join(home, 'claude');
  const fake = join(home, 'codex');
  writeFileSync(disallowed, '#!' + process.execPath + '\nrequire("node:fs").writeFileSync(process.env.MARK, "called");',
    { mode: 0o700 });
  symlinkSync(disallowed, fake);
  const mark = join(home, 'invoked');
  const msg = await command(home, 'sender:a', ['send', 'codex:' + thread, 'test'],
    { ROOM_CODEX_BIN: fake, MARK: mark }, 2);
  assert.equal(msg.delivery, 'unavailable');
  assert.equal(existsSync(mark), false);
});
