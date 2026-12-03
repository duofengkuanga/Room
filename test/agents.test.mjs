import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));

test('room agents reports, replaces and clears host selections independently of the message database', t => {
  const home = mkdtempSync(join(tmpdir(), 'room-agents-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: process.env.PATH, ROOM_HOME: join(home, 'mail') };
  const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], {env, encoding:'utf8'});
  const read = (...args) => {
    const result = invoke('agents', ...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  assert.deepEqual(JSON.parse(read('--json')), { agents: ['codex', 'agy'] });
  assert.equal(read('--csv'), 'codex,agy');
  assert.equal(existsSync(join(home, '.config')), false);
  assert.equal(existsSync(env.ROOM_HOME), false);
  assert.deepEqual(JSON.parse(read('--set', 'opencode,pi', '--json')), { agents: ['pi', 'opencode'] });
  assert.equal(read('--csv'), 'pi,opencode');
  assert.equal(invoke('agents', '--set', 'wrong').status, 1);
  assert.equal(invoke('agents', '--json', '--csv').status, 1);
  assert.equal(read('--csv'), 'pi,opencode');
  assert.equal(read('--set', 'none', '--csv'), 'none');
  assert.match(read('--human'), /无/);
  assert.equal(invoke('who', '--set', 'agy').status, 1);
});
