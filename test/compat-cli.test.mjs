import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DatabaseSync } from '../lib/sqlite.mjs';
import { stripHostSessionEnv } from '../lib/identity.mjs';
import { Room } from '../lib/room.mjs';

const bin = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'room-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = stripHostSessionEnv(process.env, {
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, '.config'),
    ROOM_HOME: join(dir, 'room'),
    CODEX_HOME: join(dir, 'codex'),
    GROK_HOME: join(dir, 'grok'),
    GROK_LEADER_SOCKET: '',
    PI_CODING_AGENT_DIR: join(dir, 'pi'),
    OPENCODE_CONFIG_DIR: join(dir, 'oc')
  });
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

test('project DMs select one active peer across worktrees and preserve old aliases', t => {
  let first, second;
  t.after(() => { first?.close(); second?.close(); });
  const {dir, env, call} = sandbox(t);
  const project = join(dir, 'ReviewApp'), worktree = join(dir, 'bugfix');
  execFileSync('git', ['init', '--quiet', project]);
  execFileSync('git', ['-C', project, '-c', 'user.email=room@example.invalid', '-c', 'user.name=Room',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '--quiet', '-m', 'fixture']);
  execFileSync('git', ['-C', project, 'worktree', 'add', '--quiet', '--detach', worktree]);
  const subdir = join(worktree, 'src');
  mkdirSync(subdir);
  first = new Room('pi:first', env.ROOM_HOME);
  second = new Room('pi:second', env.ROOM_HOME);
  first.catalog.receiverConnected(subdir);
  call('sample:pi.ReviewApp', 'join');
  const actor = 'sample:sender';
  const post = (...args) => spawnSync(process.execPath, [bin, 'dm', 'pi.ReviewApp', 'review', '--no-wake', '--json', ...args],
    {env:{...env, ROOM_SESSION:actor}, encoding:'utf8'});
  const peers = call(actor, 'who', '--json').entries;
  assert.equal(peers.find(row => row.address === first.session).project, 'ReviewApp');
  assert.equal(peers.find(row => row.address === second.session).active, false);
  const sent = JSON.parse(post('--id', 'review-job').stdout);
  assert.equal(sent.recipient, first.session);
  second.catalog.receiverConnected(project);
  const ambiguous = JSON.parse(post().stdout);
  assert.equal(ambiguous.stored, false);
  assert.match(ambiguous.error, /pi:first.*pi:second/);
  assert.deepEqual(JSON.parse(post('--id', 'review-job').stdout), sent);
  const conflict = spawnSync(process.execPath, [bin, 'dm', 'pi.ReviewApp', 'different', '--no-wake', '--id', 'review-job', '--json'],
    {env:{...env, ROOM_SESSION:actor}, encoding:'utf8'});
  assert.match(JSON.parse(conflict.stdout).error, /already in use/);
  assert.equal(first.inbox().length, 1);
  assert.equal(second.inbox().length, 0);
  assert.equal(call(first.session, 'dm', 'pi.ReviewApp', 'another peer', '--no-wake').recipient, second.session);
  first.catalog.receiverDisconnected();
  second.catalog.receiverDisconnected();
  assert.equal(JSON.parse(post().stdout).stored, false);
  assert.deepEqual(JSON.parse(post('--id', 'review-job').stdout), sent);
  assert.throws(() => second.catalog.rename('pi.ReviewApp'), /reserved/);
  second.catalog.db.prepare('INSERT INTO room_names(address,name) VALUES(?,?)').run(second.session, 'pi.ReviewApp');
  assert.equal(JSON.parse(post().stdout).recipient, second.session);
  const old = call(actor, 'dm', second.session, 'review', '--id', 'legacy-alias', '--no-wake', '--json');
  assert.deepEqual(JSON.parse(post('--id', 'legacy-alias').stdout), old);
  second.catalog.rename(null, {clear:true});
  assert.deepEqual(JSON.parse(post('--id', 'legacy-alias').stdout), old);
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
  const { call, env, dir } = sandbox(t);
  const state = call('', 'doctor', '--fix');
  assert.ok(state.ok && state.skills.every((s) => existsSync(s.path)));
  const skill = join(env.CODEX_HOME, 'skills', 'room', 'SKILL.md');
  const skillText = readFileSync(skill, 'utf8');
  assert.match(skillText, /\n\n## Installation command\n\n[\s\S]*```json\n\[".*"\]\n```\n/);
  const command = JSON.parse(skillText.split('\n').find(line => line.startsWith('["')));
  assert.deepEqual(command, [process.execPath, bin]);
  assert.equal(JSON.parse(execFileSync(command[0], [...command.slice(1), 'version', '--json'], {
    env, cwd:dir, encoding:'utf8',
  })).name, 'room');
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

test('installation remembers the chosen agents independently of the room database', t => {
  const {call, env, dir} = sandbox(t);
  const selection = join(env.XDG_CONFIG_HOME, 'room', 'skill-agents.json');
  const agy = join(dir, '.gemini', 'config', 'skills', 'room', 'SKILL.md');
  const pi = join(env.PI_CODING_AGENT_DIR, 'extensions', 'room.js');
  const oc = join(env.OPENCODE_CONFIG_DIR, 'plugins', 'room.js');
  assert.deepEqual(call('', 'doctor').agents, ['codex', 'agy']);
  assert.equal(existsSync(selection), false);
  assert.deepEqual(call('', 'skill', 'install').map(s => s.agent), ['codex', 'agy']);
  assert.ok(existsSync(agy));
  assert.ok(!existsSync(pi) && !existsSync(oc));

  call('', 'skill', 'install', '--agents', 'pi,opencode');
  assert.ok(existsSync(pi) && existsSync(oc) && !existsSync(agy));
  env.ROOM_HOME = join(dir, 'other-mailbox');
  rmSync(pi);
  assert.deepEqual(call('', 'doctor').agents, ['pi', 'opencode']);
  assert.equal(call('', 'doctor').ok, false);
  assert.equal(call('', 'doctor', '--fix').ok, true);
  assert.ok(existsSync(pi) && !existsSync(agy));
  for (const invalid of ['codex,typo', 'pi,pi', 'none,codex', '']) {
    const failure = spawnSync(process.execPath, [bin, 'skill', 'install', '--agents', invalid], {env, encoding:'utf8'});
    assert.equal(failure.status, 1, invalid);
    assert.deepEqual(JSON.parse(readFileSync(selection, 'utf8')).agents, ['pi', 'opencode']);
  }
  assert.deepEqual(call('', 'skill', 'install', '--agents', 'none'), []);
  assert.ok(!existsSync(oc) && !existsSync(pi));
  assert.deepEqual(call('', 'skill', 'install'), []);
  assert.deepEqual(call('', 'doctor', '--fix').agents, []);
});

test('repair adopts managed legacy installs; deselection preserves shared and customized resources', t => {
  const {call, env, dir} = sandbox(t);
  const selection = join(env.XDG_CONFIG_HOME, 'room', 'skill-agents.json');
  const piDir = join(env.PI_CODING_AGENT_DIR, 'skills', 'room');
  const agyDir = join(dir, '.gemini', 'config', 'skills', 'room');
  const piLoader = join(env.PI_CODING_AGENT_DIR, 'extensions', 'room.js');
  const ocLoader = join(env.OPENCODE_CONFIG_DIR, 'plugins', 'room.js');
  call('', 'skill', 'install', '--agents', 'pi,opencode');
  rmSync(selection);
  rmSync(piLoader); // A partial installation from before agent preferences existed.
  rmSync(join(env.OPENCODE_CONFIG_DIR, 'skills', 'room', 'SKILL.md'));
  const migrated = call('', 'doctor', '--fix');
  assert.deepEqual(migrated.agents, ['codex', 'agy', 'pi', 'opencode']);
  assert.ok(migrated.ok && existsSync(piLoader));

  rmSync(piDir, {recursive:true});
  symlinkSync(agyDir, piDir);
  writeFileSync(ocLoader, '// user customization\n');
  const result = spawnSync(process.execPath, [bin, 'skill', 'install', '--agents', 'none'], {env, encoding:'utf8'});
  assert.equal(result.status, 0);
  assert.match(result.stderr, /kept a shared or unmanaged entry/);
  assert.ok(existsSync(join(agyDir, 'SKILL.md')) && existsSync(join(piDir, 'SKILL.md')));
  assert.equal(readFileSync(ocLoader, 'utf8'), '// user customization\n');
  assert.equal(existsSync(piLoader), false);
  assert.deepEqual(call('', 'doctor').skills, []);
});

test('concurrent agent selections leave the recorded set and its resources in agreement', async t => {
  const {call, env, dir} = sandbox(t);
  const execute = promisify(execFile);
  await Promise.all(['codex,agy', 'pi,opencode'].map(csv =>
    execute(process.execPath, [bin, 'skill', 'install', '--agents', csv], {env})));
  const report = call('', 'doctor');
  assert.ok(report.ok);
  assert.ok(['codex,agy', 'pi,opencode'].includes(report.agents.join(',')));
  for (const [agent, path] of [
    ['codex', join(env.CODEX_HOME, 'skills/room/SKILL.md')],
    ['agy', join(dir, '.gemini/config/skills/room/SKILL.md')],
    ['pi', join(env.PI_CODING_AGENT_DIR, 'extensions/room.js')],
    ['opencode', join(env.OPENCODE_CONFIG_DIR, 'plugins/room.js')]
  ]) assert.equal(existsSync(path), report.agents.includes(agent));
});

test('shared skills are reused only when current, without overwriting a shared library or saving a rejected selection', t => {
  const {call, env, dir} = sandbox(t);
  const codex = join(env.CODEX_HOME, 'skills/room/SKILL.md');
  const agySkills = join(dir, '.gemini/config/skills');
  const library = join(dir, '.agents/skills');
  const shared = join(library, 'room/SKILL.md');
  mkdirSync(join(dir, '.gemini/config'), {recursive:true});
  symlinkSync(library, agySkills);
  const install = () => spawnSync(process.execPath, [bin, 'skill', 'install', '--agents', 'codex,agy'], {env, encoding:'utf8'});
  const report = () => call('', 'doctor').skills;
  assert.deepEqual(report().map(s => s.reason), ['missing', 'conflict']);
  assert.equal(install().status, 1);
  const prefs = join(env.XDG_CONFIG_HOME, 'room/skill-agents.json');
  assert.ok(!existsSync(prefs) && !existsSync(shared) && !existsSync(codex));

  call('', 'skill', 'install', '--agents', 'codex');
  const current = readFileSync(codex, 'utf8');
  const old = '# Prior Room skill\n';
  const outdated = old + '\n<!-- room-managed:v1 sha256=' + createHash('sha256').update(old).digest('hex') + ' -->\n';
  mkdirSync(join(library, 'room'), {recursive:true});
  writeFileSync(shared, outdated);
  assert.equal(install().status, 1);
  assert.deepEqual(JSON.parse(readFileSync(prefs, 'utf8')).agents, ['codex']);
  assert.equal(readFileSync(shared, 'utf8'), outdated);
  writeFileSync(shared, current);
  assert.equal(install().status, 0);
  const status = () => report().map(s => s.reason ?? 'ok');
  assert.deepEqual(status(), ['ok', 'ok']);
  writeFileSync(codex, outdated);
  writeFileSync(shared, 'customized');
  assert.deepEqual(status(), ['outdated', 'conflict']);
});

test('loader destination clashes are rejected before installation, and configured host root aliases stay usable', t => {
  const {call, env, dir} = sandbox(t);
  const plugins = join(dir, 'shared plugins');
  for (const base of [env.PI_CODING_AGENT_DIR, env.OPENCODE_CONFIG_DIR]) mkdirSync(base);
  mkdirSync(plugins);
  symlinkSync(plugins, join(env.PI_CODING_AGENT_DIR, 'extensions'));
  symlinkSync(plugins, join(env.OPENCODE_CONFIG_DIR, 'plugins'));
  const failed = spawnSync(process.execPath, [bin, 'skill', 'install', '--agents', 'pi,opencode', '--json'], {env, encoding:'utf8'});
  assert.match(JSON.parse(failed.stdout).error, /Conflicting/);
  assert.ok(!existsSync(join(plugins, 'room.js')) && !existsSync(join(env.XDG_CONFIG_HOME, 'room/skill-agents.json')));
  assert.ok(!existsSync(join(env.PI_CODING_AGENT_DIR, 'skills/room/SKILL.md')));

  const owner = join(dir, 'private host root');
  mkdirSync(owner);
  symlinkSync(owner, env.CODEX_HOME);
  assert.ok(call('', 'skill', 'install', '--agents', 'codex').every(s => s.installed));
  // A fixed skill under one common configured root is the same resource for both chosen hosts.
  env.PI_CODING_AGENT_DIR = owner;
  assert.ok(call('', 'skill', 'install', '--agents', 'codex,pi').every(s => s.installed));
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

test('Codex discovery queries live holder PIDs once regardless of the number of archived rollouts', t => {
  const {dir, env} = sandbox(t);
  const day = join(env.CODEX_HOME, 'sessions', '2026', '11', '26');
  mkdirSync(day, {recursive:true});
  const realDay = realpathSync(day);
  const threadId = index => index.toString(16).padStart(8, '0') + '-aaaa-4bbb-8ddd-123456789abc';
  const rollout = index => join(realDay, 'rollout-2026-11-26T12-00-00-' + threadId(index) + '.jsonl');
  for (let i = 1; i <= 300; i++) writeFileSync(rollout(i), '');
  const cwd = join(dir, '项目 A');
  const meta = (index, path) => JSON.stringify({type:'session_meta', payload:{id:threadId(index), cwd:path}});
  writeFileSync(rollout(1), meta(1, cwd) + '\n' + meta(1, '/later') + '\n');
  writeFileSync(rollout(3), meta(1, cwd) + '\n');
  writeFileSync(rollout(4), '{"type":"event_msg"}\n' + meta(4, cwd) + '\n');
  writeFileSync(rollout(5), meta(5, 'relative') + '\n');
  writeFileSync(rollout(6), ' '.repeat(1024 * 1024) + meta(6, cwd) + '\n');
  writeFileSync(join(dir, 'ps'), "#!/bin/sh\nprintf '%s\\n' '40 1 /bin/codex' '41 40 worker' '90 1 other'\n", {mode:0o700});
  writeFileSync(join(dir, 'lsof'), '#!/bin/sh\necho "$*" >> "$CALLS"\ncat "$FIELDS"\nexit 1\n', {mode:0o700});
  const fields = join(dir, 'fields'), calls = join(dir, 'calls');
  const held = [301, 1, 3, 4, 5, 6, 7];
  writeFileSync(fields, 'p41\0' + held.map(i => '\nf' + i + '\0n' + rollout(i) + '\0').join('') +
    '\nf8\0n' + join(dir, 'outside.jsonl') + '\0\np90\0\nf5\0n' + rollout(2) + '\0\n');
  const discovery = new URL('../lib/codex-discovery.mjs', import.meta.url).href;
  const result = execFileSync(process.execPath, ['--input-type=module', '-e',
    'import {liveCodexSessions} from ' + JSON.stringify(discovery) + '; console.log(JSON.stringify(liveCodexSessions()))'], {
    env: {...env, PATH: dir + ':' + env.PATH, CALLS: calls, FIELDS: fields}, encoding:'utf8',
  });
  assert.deepEqual(JSON.parse(result).map(row => [row.path, row.pid, row.cwd]),
    [1, 3, 4, 5, 6, 7].map(i => [rollout(i), 41, i === 1 ? cwd : null]));
  assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n'), ['-nP -F0pn -p 40,41']);
});

test('Codex sessions lazy-enroll on first Room command and are never auto-added or resurrected by room who', t => {
  const { dir, env } = sandbox(t);
  const day = join(env.CODEX_HOME, 'sessions', '2026', '12', '25');
  mkdirSync(day, { recursive: true });
  const realDay = realpathSync(day);
  const enrolledId = '11111111-aaaa-4bbb-8ccc-123456789001';
  const wildId = '22222222-aaaa-4bbb-8ccc-123456789002';
  const project = join(dir, 'CodexApp');
  mkdirSync(project, { recursive: true });
  const enrolledRollout = join(realDay, 'rollout-2026-12-25T10-00-00-' + enrolledId + '.jsonl');
  const wildRollout = join(realDay, 'rollout-2026-12-25T10-00-00-' + wildId + '.jsonl');
  writeFileSync(enrolledRollout, JSON.stringify({ type: 'session_meta', payload: { id: enrolledId, cwd: project } }) + '\n');
  writeFileSync(wildRollout, JSON.stringify({ type: 'session_meta', payload: { id: wildId, cwd: project } }) + '\n');

  writeFileSync(join(dir, 'ps'), "#!/bin/sh\nprintf '%s\\n' '40 1 /bin/codex'\n", { mode: 0o700 });
  writeFileSync(join(dir, 'lsof'), '#!/bin/sh\ncat "$FIELDS"\nexit 1\n', { mode: 0o700 });
  const fields = join(dir, 'fields');
  writeFileSync(fields, 'p40\0\nf1\0n' + enrolledRollout + '\0\nf2\0n' + wildRollout + '\0\n');

  const run = (session, ...args) =>
    JSON.parse(
      execFileSync(process.execPath, [bin, ...args, '--json'], {
        cwd: project,
        encoding: 'utf8',
        env: {
          ...env,
          PATH: dir + ':' + env.PATH,
          FIELDS: fields,
          ROOM_SESSION: session,
          CODEX_THREAD_ID: session.startsWith('codex:') ? session.slice(6) : ''
        }
      })
    );

  // Before running any Room command, neither live Codex session appears in room who.
  assert.deepEqual(run('', 'who').entries, []);

  // First Room command inside enrolledId lazy-enrolls only that session; wildId stays out of room who.
  assert.equal(run('codex:' + enrolledId, 'join').address, 'codex:' + enrolledId);
  const afterJoin = run('', 'who').entries;
  assert.deepEqual(afterJoin.map((e) => e.address), ['codex:' + enrolledId]);
  assert.equal(afterJoin[0].active, true);
  assert.equal(afterJoin[0].cwd, project);

  // After room leave, room who does NOT resurrect the still-running Codex session.
  assert.equal(run('', 'leave', 'codex:' + enrolledId).removed, true);
  assert.deepEqual(run('', 'who').entries, []);
});
