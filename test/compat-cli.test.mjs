import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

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
    PI_SESSION_ID: '',
    GROK_SESSION_ID: '',
    HERMES_SESSION_ID: '',
    ANTIGRAVITY_CONVERSATION_ID: '',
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
test('a shell observer can read a public channel and whoami requires a session even in an empty room', t => {
  const {call, env} = sandbox(t);
  const self = spawnSync(process.execPath, [bin, 'whoami', '--json'], {
    env: {...env, ROOM_SESSION: ''}, encoding: 'utf8',
  });
  assert.equal(self.status, 1);
  assert.match(JSON.parse(self.stdout).error, /ROOM_SESSION/);
  call('sample:writer', 'send', 'updates', 'public note');
  assert.equal(call('', 'read', 'updates')[0].body, 'public note');
  const badSource = spawnSync(process.execPath, [bin, 'send', 'updates', 'note', '--codex-source', 'sample:writer', '--json'], {
    env: {...env, ROOM_SESSION: 'sample:writer'}, encoding: 'utf8',
  });
  assert.equal(badSource.status, 1);
  assert.match(JSON.parse(badSource.stdout).error, /Codex source/);
});

test('read resolves a visible message ID before a channel with the same name', t => {
  const {call} = sandbox(t);
  call('test:reader', 'join');
  call('test:writer', 'send', 'news', 'public update');
  call('test:writer', 'dm', 'test:reader', 'private update', '--id', 'news', '--no-wake');
  assert.equal(call('test:reader', 'read', 'news').body, 'private update');
  assert.equal(call('test:reader', 'read', 'news', '--channel')[0].body, 'public update');
  assert.equal(call('test:other', 'read', 'news')[0].body, 'public update');
});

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
  assert.deepEqual(call('human:tester', 'notify-when-idle', 'pi:worker'), sub);
  call('pi:worker', 'activity', 'idle');
  call('pi:worker', 'activity', 'idle');
  assert.equal(call('human:tester', 'inbox').filter((m) => m.body.includes('idle notice')).length, 1);
  const immediate = call('human:tester', 'notify-when-idle', 'pi:worker');
  assert.equal(immediate.status, 'idle');
  assert.equal(call('human:tester', 'read', immediate.notice).delivery, 'skipped');
  const bad = spawnSync(
    process.execPath,
    [bin, 'dm', 'sample:elsewhere', 'hi', '--as', 'someone', '--json'],
    { env: { ...env, ROOM_SESSION: 'pi:worker' }, encoding: 'utf8' }
  );
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).stored, false);
});

test('a rejected idle transition keeps the active Codex turn until idle commits', t => {
  const {env} = sandbox(t);
  const thread = 'ab12cd34-aaaa-4abc-8ccc-123456789abc';
  const activity = (...args) => spawnSync(process.execPath, [bin, 'activity', ...args, '--json'], {
    env:{...env, ROOM_SESSION:'codex:' + thread, CODEX_THREAD_ID:thread}, encoding:'utf8',
  });
  assert.equal(activity('busy', '--endpoint', 'ws://127.0.0.1:39112', '--turn-id', 'turn-1').status, 0);
  const db = new DatabaseSync(join(env.ROOM_HOME, 'room.sqlite'));
  try {
    db.exec(`CREATE TRIGGER reject_idle BEFORE INSERT ON room_activity WHEN NEW.status='idle'
      BEGIN SELECT RAISE(ABORT, 'test rejected idle'); END`);
    const failed = activity('idle');
    assert.equal(failed.status, 1);
    assert.match(JSON.parse(failed.stdout).error, /test rejected idle/);
    const turns = db.prepare('SELECT count(*) n FROM room_codex_turns');
    assert.equal(turns.get().n, 1);
    db.exec('DROP TRIGGER reject_idle');
    assert.equal(activity('idle').status, 0);
    assert.equal(turns.get().n, 0);
  } finally { db.close(); }
});
test('mixed parked and deferred deliveries have the same outcome in the CLI and statistics', t => {
  const {call, env} = sandbox(t);
  const thread = 'ab12cd34-aaaa-4abc-8ccc-123456789abc';
  const busy = 'codex:' + thread;
  execFileSync(process.execPath, [bin, 'activity', 'busy'], {
    env: {...env, ROOM_SESSION:busy, CODEX_THREAD_ID:thread},
  });
  call('sample:reader', 'join');
  const sent = call('sample:writer', 'send', 'updates', '@' + busy + ' @sample:reader', '--json');
  assert.deepEqual(sent.deliveries.map(m => m.delivery), ['deferred', 'stored']);
  assert.equal(sent.wake, 'parked');
  const stats = call('sample:writer', 'stats', 'updates', '--json');
  assert.equal(stats.outcomes[sent.wake], 1);
  assert.equal(stats.deliveryOutcomes.deferred, 1);
  assert.equal(stats.deliveryOutcomes.parked, 1);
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

test('Codex discovery queries live holder PIDs once regardless of the number of archived rollouts', {
  skip: process.platform === 'win32',
}, t => {
  const {dir, env} = sandbox(t);
  const day = join(env.CODEX_HOME, 'sessions', '2026', '11', '26');
  mkdirSync(day, {recursive:true});
  const realDay = realpathSync(day);
  const rollout = index => join(realDay, 'rollout-2026-11-26T12-00-00-' +
    index.toString(16).padStart(8, '0') + '-aaaa-4bbb-8ddd-123456789abc.jsonl');
  for (let i = 1; i <= 300; i++) writeFileSync(rollout(i), '');
  writeFileSync(join(dir, 'ps'), "#!/bin/sh\nprintf '%s\\n' '40 1 /bin/codex' '41 40 worker' '90 1 other'\n", {mode:0o700});
  writeFileSync(join(dir, 'lsof'), '#!/bin/sh\necho "$*" >> "$CALLS"\ncat "$FIELDS"\nexit 1\n', {mode:0o700});
  const fields = join(dir, 'fields'), calls = join(dir, 'calls');
  writeFileSync(fields, 'p41\0\nf2\0n' + rollout(301) + '\0\nf3\0n' + rollout(1) + '\0\nf4\0n' + join(dir, 'outside.jsonl') +
    '\0\np90\0\nf5\0n' + rollout(2) + '\0\n');
  const discovery = new URL('../lib/codex-discovery.mjs', import.meta.url).href;
  const result = execFileSync(process.execPath, ['--input-type=module', '-e',
    'import {liveCodexSessions} from ' + JSON.stringify(discovery) + '; console.log(JSON.stringify(liveCodexSessions()))'], {
    env: {...env, PATH: dir + ':' + env.PATH, CALLS: calls, FIELDS: fields}, encoding:'utf8',
  });
  assert.deepEqual(JSON.parse(result).map(row => [row.path, row.pid]), [[rollout(1), 41]]);
  assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n'), ['-nP -F0pn -p 40,41']);
});
