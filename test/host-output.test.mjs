import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Room } from '../lib/room.mjs';
import { stripHostSessionEnv } from '../lib/identity.mjs';

const cli = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));
const tty = '--import=data:text/javascript,' + encodeURIComponent("Object.defineProperty(process.stdout, 'isTTY', {value:true})");

test('host CLI reports can be read in a terminal while hooks and explicit JSON retain machine results', t => {
  const dir = mkdtempSync(join(tmpdir(), 'room-host-output-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const env = stripHostSessionEnv(process.env, {HOME:dir, ROOM_HOME:dir, ROOM_LANG:'zh', ROOM_SESSION:'sample:peer',
    ROOM_CMUX_BIN:join(dir, 'absent'), CMUX_SURFACE_ID:'12345678-aaaa-4bbb-8ddd-123456789abc'});
  const run = (args, {terminal = false, input} = {}) => execFileSync(process.execPath,
    [...(terminal ? [tty] : []), cli, ...args], {cwd:dir, env, input, encoding:'utf8'}).trim();

  const agy = ['agy', 'status'];
  assert.deepEqual(JSON.parse(run(agy)), {target:'agy:receiver', running:false});
  assert.match(run(agy, {terminal:true}), /接收端已停止.*agy:receiver/);
  assert.equal(run([...agy, '--human']), run(agy, {terminal:true}));
  assert.equal(run(['--human', ...agy]), run(agy, {terminal:true}));
  assert.deepEqual(JSON.parse(run([...agy, '--json'], {terminal:true})), JSON.parse(run(agy)));
  const input = JSON.stringify({conversationId:'22345678-aaaa-4bbb-8ddd-123456789abc'});
  assert.deepEqual(JSON.parse(run(['agy', 'hook', 'session-start', '--human'], {terminal:true, input})), {});
  const session = new Room(null, dir);
  try {
    session.catalog.db.prepare('INSERT INTO agy_worker(slot,generation,pid,cwd,status) VALUES(1,?,?,?,?)')
      .run('legacy-worker', process.pid, 'one\ntwo\x1b[2J', 'idle');
    assert.match(run([...agy, '--human']), /one\\u\{a\}two\\u\{1b\}\[2J/);
  } finally { session.close(); }

  assert.deepEqual(JSON.parse(run(['cmux', 'list'])), []);
  assert.match(run(['cmux', 'list'], {terminal:true}), /room cmux join/);
  const binding = JSON.parse(run(['cmux', 'join', '--json'], {terminal:true}));
  assert.equal(binding.address, env.ROOM_SESSION);
  assert.ok(run(['cmux', 'list', '--human']).includes(binding.surface));
  assert.equal(JSON.parse(run(['cmux', 'leave'])).joined, false);
  assert.equal(run(['lan', 'status'], {terminal:true}), run(['lan', 'status', '--human']));
  assert.match(run(['lan', 'status', '--human']), /Room LAN.*未运行/);
  assert.deepEqual(JSON.parse(run(['lan', 'who', '--json'], {terminal:true})), {v:1, peers:[]});
  assert.match(run(['lan', 'peers']), /配对/);
  const startup = JSON.parse(run(['lan', 'autostart', 'on', '--json']));
  assert.ok(startup.enabled && startup.path.startsWith(dir + '/Library/LaunchAgents/'));
  assert.deepEqual(JSON.parse(run(['--json', 'lan', 'autostart', 'off'])), {enabled:false, removed:true});
  for (const cmd of ['agy', 'cmux', 'lan']) assert.ok(JSON.parse(run([cmd, '--help', '--json'])).usage.includes('room ' + cmd));
});

test('foreground agy reports readiness and releases its receiver on interrupt', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'room-foreground-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const executable = join(dir, 'agy');
  writeFileSync(executable, '#!/bin/sh\nexit 0\n', {mode:0o700});
  const env = {...process.env, HOME:dir, ROOM_HOME:dir, ROOM_AGY_BIN:executable};
  const child = spawn(process.execPath, [cli, 'agy', 'serve', '--cwd', dir, '--human'], {env, stdio:['ignore','pipe','ignore']});
  const exited = new Promise(resolve => child.once('close', resolve));
  let message = '';
  child.stdout.setEncoding('utf8').on('data', text => { message += text; });
  try {
    const deadline = Date.now() + 5000;
    while (!message.includes('Ctrl+C') && child.exitCode === null && Date.now() < deadline) await delay(25);
    assert.ok(message.includes('agy:receiver') && message.includes(dir) && message.includes('Ctrl+C'));
    child.kill('SIGINT');
    assert.equal(await exited, 0);
    const stopped = execFileSync(process.execPath, [cli, 'agy', 'status', '--json'], {env, encoding:'utf8'});
    assert.equal(JSON.parse(stopped).running, false);
  } finally { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; }
});
