import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'room-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    ROOM_HOME: join(dir, 'room'),
    CODEX_HOME: join(dir, 'codex'),
    PI_CODING_AGENT_DIR: join(dir, 'pi'),
    OPENCODE_CONFIG_DIR: join(dir, 'oc'),
    CODEX_THREAD_ID: '',
    ROOM_VIA: ''
  };
  const call = (session, ...args) =>
    JSON.parse(
      execFileSync(process.execPath, [bin, ...args], {
        encoding: 'utf8',
        env: { ...env, ROOM_SESSION: session }
      })
    );
  return { dir, env, call };
}
test('named peers, channel cursors, unread threads, DM JSON, silent batches and stats work via CLI', (t) => {
  const { call, dir } = sandbox(t);
  call('sample:first', 'join');
  call('pi:second', 'join');
  call('pi:second', 'rename', 'reviewer');
  assert.equal(call('pi:second', 'whoami', '--json').name, 'reviewer');
  assert.equal(call('sample:first', 'who', '--json').entries.length, 2);
  const req = call('sample:first', 'send', 'design', 'Please review @reviewer', '--json');
  assert.equal(req.seq, 1);
  assert.equal(req.command, 'send');
  assert.equal(req.stored, true);
  assert.equal(call('pi:second', 'inbox', '--json')[0].channel, 'design');
  assert.equal(call('pi:second', 'read', 'design', '--peek').length, 1);
  assert.equal(call('pi:second', 'read', 'design').length, 1);
  assert.deepEqual(call('pi:second', 'read', 'design'), []);
  const reply = call('pi:second', 'send', 'design', 'Done', '--reply-to', '1', '--json');
  assert.equal(reply.reply_to, 1);
  assert.equal(reply.deliveries[0].recipient, 'sample:first');
  const file = join(dir, 'batch.json');
  writeFileSync(file, JSON.stringify(['task one', 'task two']));
  const dm = call('sample:first', 'dm', 'reviewer', '--batch', file, '--no-wake', '--json');
  assert.equal(dm.wake, 'skipped');
  assert.equal(dm.delivery, 'skipped');
  assert.match(dm.body, /task two/);
  const stats = call('sample:first', 'stats', '--json');
  assert.equal(stats.batchedMessages, 1);
  assert.equal(stats.explicitBatchSavedRequests, 1);
  call('pi:second', 'rename', '--clear');
  assert.equal(call('pi:second', 'whoami').name, null);
});
test('idle subscription produces one notification, and shell actors cannot override native identities', (t) => {
  const { call, env } = sandbox(t);
  call('pi:worker', 'activity', 'busy');
  const sub = call('human:tester', 'notify-when-idle', 'pi:worker');
  assert.equal(sub.status, 'subscribed');
  call('pi:worker', 'activity', 'idle');
  call('pi:worker', 'activity', 'idle');
  assert.equal(call('human:tester', 'inbox').filter((m) => m.body.includes('idle notice')).length, 1);
  const bad = spawnSync(
    process.execPath,
    [bin, 'dm', 'sample:elsewhere', 'hi', '--as', 'someone', '--json'],
    { env: { ...env, ROOM_SESSION: 'pi:worker' }, encoding: 'utf8' }
  );
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).stored, false);
});
test('doctor repair installs only managed resources and Codex history is distinct from the roster', (t) => {
  const { call, env } = sandbox(t);
  const state = call('', 'doctor', '--fix');
  assert.ok(state.ok && state.skills.every((s) => existsSync(s.path)));
  const skill = join(env.CODEX_HOME, 'skills', 'room', 'SKILL.md');
  writeFileSync(skill, 'my unmanaged skill');
  const bad = spawnSync(process.execPath, [bin, 'skill', 'install'], {
    env: { ...env, ROOM_SESSION: '' },
    encoding: 'utf8'
  });
  assert.equal(bad.status, 1);
  assert.equal(readFileSync(skill, 'utf8'), 'my unmanaged skill');
  const day = join(env.CODEX_HOME, 'sessions', '2026', '11', '26');
  mkdirSync(day, { recursive: true });
  const id = '11111111-aaaa-4bbb-8ddd-123456789abc';
  writeFileSync(join(day, 'rollout-2026-11-26T11-00-00-' + id + '.jsonl'), '');
  assert.equal(call('', 'codex-sessions', '--limit', '1')[0].threadId, id);
  assert.deepEqual(call('', 'peers'), []);
});

test('a local address containing @ cannot capture a DM intended for a remote peer', (t) => {
  const { call, env } = sandbox(t);
  call('sample:worker@office', 'join');
  const r = spawnSync(
    process.execPath,
    [bin, 'dm', 'sample:worker@office', 'intended only for the paired machine', '--json'],
    {
      env: { ...env, ROOM_SESSION: 'sample:sender' },
      encoding: 'utf8'
    }
  );
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).stored, false);
  assert.deepEqual(call('sample:worker@office', 'inbox'), []);
  assert.equal(
    call('sample:sender', 'dm', '--local', 'sample:worker@office', 'local only', '--json').stored,
    true
  );
});
