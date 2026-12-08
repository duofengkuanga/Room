import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));
const thread = 'abc12345-aaaa-4bbb-8ccc-123456789abc';

// Run separately so the fixture serves real Unix WebSocket frames during synchronous CLI calls.
function daemon() {
  const fs = require('node:fs');
  const unix = process.env.SOCKET_PATH;
  Bun.serve({
    unix,
    fetch(req, server) {
      if (!server.upgrade(req)) return new Response('WebSocket required', { status: 400 });
    },
    websocket: {
      message(ws, text) {
        const { id, method, params } = JSON.parse(text);
        const mode = fs.readFileSync('mode', 'utf8');
        fs.appendFileSync('calls', JSON.stringify({ method, params }) + '\n');
        const reply = result => ws.send(JSON.stringify({ id, result }));
        if (method === 'initialize') reply({ userAgent: 'fixture' });
        if (method === 'thread/read') {
          const id = mode === 'wrong-thread' ? 'another-thread' : process.env.THREAD;
          reply({ thread: { id, status: { type: mode === 'unloaded' ? 'notLoaded' : 'active' } } });
        }
        if (method === 'thread/turns/list') {
          reply({ data: [{ id: 'turn-1', status: mode === 'ended' ? 'completed' : 'inProgress', items: [] }] });
        }
        if (method === 'turn/steer') {
          if (mode === 'drop') return ws.close();
          if (mode === 'stale') return ws.send(JSON.stringify({ id, error: { code: -32600, message: 'expectedTurnId mismatch' } }));
          reply({ turnId: 'turn-1' });
        }
      },
    },
  });
  fs.chmodSync(unix, 0o600);
  console.log('ready');
}

const hasBun = spawnSync('bun', ['--version']).status === 0;
for (const runtime of [process.execPath, 'bun']) {
  const name = runtime === 'bun' ? 'Bun' : 'Node';
  test('Codex steers the exact active daemon turn and queues only safe fallbacks with ' + name, {
    skip: !hasBun && 'Bun is required for the Unix WebSocket fixture.',
    timeout: 30000,
  }, t => checkDaemon(t, runtime));
}

async function checkDaemon(t, runtime) {
  const home = mkdtempSync('/tmp/room-turn-');
  const env = { PATH: process.env.PATH, HOME: home, ROOM_HOME: home, CODEX_HOME: home, THREAD: thread,
    ROOM_CODEX_BIN: join(home, 'codex'), SOCKET_PATH: join(home, 'daemon.sock') };
  const server = spawn('bun', ['-e', '(' + daemon.toString() + ')()'], { cwd: home, env, stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(server, 'close');
  t.after(async () => {
    server.kill();
    await closed;
    rmSync(home, { recursive: true, force: true });
  });
  const [ready] = await Promise.race([once(server.stdout, 'data'), closed]);
  assert.equal(String(ready).trim(), 'ready');
  symlinkSync('daemon.sock', join(home, 'control.sock'));
  env.SOCKET_PATH = join(home, 'control.sock');
  writeFileSync(env.ROOM_CODEX_BIN, `#!${process.execPath}
const args = process.argv.slice(2);
require('node:fs').appendFileSync('calls', JSON.stringify({ args }) + '\\n');
if (args.join(' ') === 'app-server daemon version') console.log(JSON.stringify({ status: 'running', socketPath: process.env.SOCKET_PATH }));
else if (args.join(' ') === 'queue --help') console.log('--thread --message --resume');
else if (args[0] !== 'queue' || args[1] !== '--thread') process.exit(1);
`, { mode: 0o700 });
  function command(args, code = 0) {
    const session = args[0] === 'join' ? 'codex:' + thread : 'fixture:peer';
    const result = spawnSync(runtime, [cli, ...args, '--json'], {
      cwd: home, env: { ...env, ROOM_SESSION: session, CODEX_THREAD_ID: thread }, encoding: 'utf8', timeout: 7000,
    });
    assert.equal(result.status, code, result.stderr || result.stdout || String(result.error));
    return JSON.parse(result.stdout);
  }
  command(['join']);
  for (const [mode, expected] of [['active', 'submitted'], ['unloaded', 'queued'], ['wrong-thread', 'queued'],
    ['ended', 'queued'], ['stale', 'queued'], ['drop', 'unknown']]) {
    writeFileSync(join(home, 'mode'), mode);
    writeFileSync(join(home, 'calls'), '');
    for (let i = 0; i < 2; i++) {
      const receipt = command(['send', 'codex:' + thread, 'probe ' + mode, '--id', mode], expected === 'unknown' ? 3 : 0);
      assert.equal(receipt.delivery, expected, mode);
    }
    const calls = readFileSync(join(home, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const rpc = calls.filter(c => c.method);
    const methods = ['initialize', 'initialized', 'thread/read'];
    if (!['unloaded', 'wrong-thread'].includes(mode)) methods.push('thread/turns/list');
    if (['active', 'stale', 'drop'].includes(mode)) methods.push('turn/steer');
    assert.deepEqual(rpc.map(c => c.method), methods, mode);
    assert.equal(rpc[2].params.includeTurns, false);
    for (const call of rpc.slice(2)) assert.equal(call.params.threadId, thread);
    if (rpc[3]) {
      assert.equal(rpc[3].params.limit, 1);
      assert.equal(rpc[3].params.sortDirection, 'desc');
      assert.equal(rpc[3].params.itemsView, 'notLoaded');
    }
    if (rpc[4]) {
      assert.equal(rpc[4].params.expectedTurnId, 'turn-1');
      assert.ok(rpc[4].params.input[0].text.includes('probe ' + mode));
    }
    const queue = calls.filter(c => c.args?.[0] === 'queue');
    assert.deepEqual(queue.map(c => c.args[1]), expected === 'queued' ? ['--help', '--thread'] : [], mode);
    if (queue.length) {
      assert.equal(queue[1].args[2], thread);
      assert.ok(queue[1].args.includes('--resume'));
    }
  }
}
