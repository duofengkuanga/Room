import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Room } from '../lib/room.mjs';
import { agyEndpointsPath, registerAntigravityEndpoint } from '../integrations/hosts/agy-session.mjs';
import { readState, registerWatch } from '../integrations/lark/lark.mjs';
import { addAsk, joinParty, party } from '../integrations/lark/party.mjs';
import { configureHub, hubState } from '../integrations/lark/hub.mjs';

const cli = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'room-leave-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const roomHome = join(home, '.room');
  const env = {
    ...process.env,
    HOME: home,
    ROOM_HOME: roomHome,
    CODEX_HOME: join(home, '.codex'),
    GROK_HOME: join(home, '.grok'),
    GROK_LEADER_SOCKET: '',
    CODEX_THREAD_ID: '',
    GROK_SESSION_ID: '',
    PI_SESSION_ID: '',
    HERMES_SESSION_ID: '',
    ANTIGRAVITY_CONVERSATION_ID: '',
    ANTIGRAVITY_LS_ADDRESS: '',
    ANTIGRAVITY_CSRF_TOKEN: '',
    ANTIGRAVITY_AGENTAPI_EXE: '',
    ROOM_VIA: ''
  };
  const run = (session, ...args) =>
    execFileSync(process.execPath, [cli, ...args], {
      cwd: home,
      encoding: 'utf8',
      env: {
        ...env,
        ROOM_SESSION: session,
        CODEX_THREAD_ID: session.startsWith('codex:') ? session.slice(6) : '',
        ANTIGRAVITY_CONVERSATION_ID: session.startsWith('antigravity:') ? session.slice(12) : ''
      }
    }).trim();
  const runFail = (session, ...args) => {
    try {
      run(session, ...args);
      assert.fail('Expected command to fail: ' + args.join(' '));
    } catch (error) {
      return {
        status: error.status,
        stdout: String(error.stdout || '').trim(),
        stderr: String(error.stderr || '').trim()
      };
    }
  };
  return { home, roomHome, env, run, runFail };
}

test('room leave unregisters the current session cleanly and is idempotent when already absent', (t) => {
  const { run } = fixture(t);
  const self = 'example:temp';
  run(self, 'join');
  run(self, 'rename', 'temp-worker');
  assert.deepEqual(JSON.parse(run(self, 'peers')), [self]);

  const left = JSON.parse(run(self, 'leave'));
  assert.deepEqual(left, {
    address: self,
    name: 'temp-worker',
    removed: true,
    historyRetained: false
  });
  assert.deepEqual(JSON.parse(run('', 'peers')), []);

  // Leaving again from the same session does not re-enroll it and reports removed: false.
  const again = JSON.parse(run(self, 'leave'));
  assert.deepEqual(again, {
    address: self,
    removed: false,
    historyRetained: false
  });
  assert.match(run(self, 'leave', '--human'), /会话未登记\n地址  example:temp/);
  assert.deepEqual(JSON.parse(run('', 'peers')), []);
});

test('room leave can unregister another old session by alias, short id or full address without enrolling the caller', (t) => {
  const { run } = fixture(t);
  const oldA = 'example:old-alpha';
  const oldB = 'pi:11111111-2222-4333-8444-555555555555';
  const oldC = 'example:old-gamma';
  const observer = 'example:unregistered-caller';

  run(oldA, 'join');
  run(oldA, 'rename', 'stale-alpha');
  run(oldB, 'join');
  run(oldC, 'join');

  // Unregister by alias from an external shell (no ROOM_SESSION).
  const humanOut = run('', 'leave', 'stale-alpha', '--human');
  assert.match(humanOut, /已取消登记\n别名  stale-alpha\n地址  example:old-alpha/);
  assert.doesNotMatch(humanOut, /账本/);

  // Unregister by short ID using the unregister alias from an unregistered session without enrolling caller.
  const byShort = JSON.parse(run(observer, 'unregister', 'pi-11111111'));
  assert.deepEqual(byShort, {
    address: oldB,
    removed: true,
    historyRetained: false
  });

  // Unregister by full address.
  const byAddr = JSON.parse(run('', 'leave', oldC));
  assert.deepEqual(byAddr, {
    address: oldC,
    removed: true,
    historyRetained: false
  });

  assert.deepEqual(JSON.parse(run('', 'peers')), []);
});

test('room leave preserves message history via offline reservation, frees alias and cleans up session state', async (t) => {
  const { roomHome, run, runFail } = fixture(t);
  const alice = 'example:alice';
  const bob = 'example:bob';
  const carol = 'example:carol';

  run(alice, 'join');
  run(bob, 'join');
  run(bob, 'rename', 'reviewer');
  run(bob, 'activity', 'busy');
  run(alice, 'notify-when-idle', 'reviewer');
  run(alice, 'dm', 'reviewer', 'Please inspect this diff', '--id', 'msg-history-1');

  const humanLeave = run('', 'leave', 'reviewer', '--human');
  assert.match(humanLeave, /已取消登记\n别名  reviewer\n地址  example:bob\n账本  已保留历史消息，不再出现在名册中/);

  // Removed from peers, enrolled sessions, and who (--verbose included).
  assert.deepEqual(JSON.parse(run('', 'peers')), [alice]);
  assert.equal(JSON.parse(run('', 'who')).some((p) => p.address === bob), false);
  assert.doesNotMatch(run('', 'who', '--human', '--verbose'), /example:bob|reviewer/);

  const inspect = new Room(null, roomHome);
  try {
    assert.deepEqual(inspect.enrolledSessions(), [alice]);
    assert.equal(
      inspect.catalog.db.prepare('SELECT count(*) c FROM room_idle_watches WHERE subscriber=? OR target=?').get(bob, bob).c,
      0
    );
    assert.equal(inspect.catalog.db.prepare('SELECT count(*) c FROM room_activity WHERE address=?').get(bob).c, 0);
  } finally {
    inspect.close();
  }

  // Original message history remains readable for sender.
  assert.equal(JSON.parse(run(alice, 'read', 'msg-history-1')).body, 'Please inspect this diff');

  // Freed alias can be claimed immediately by another session without --force.
  run(carol, 'join');
  run(carol, 'rename', 'reviewer');
  assert.equal(JSON.parse(run(carol, 'whoami')).name, 'reviewer');

  // Direct send to unregistered bob fails; dm parks cleanly; re-joining bob restores enrollment and reads both messages.
  const directSend = runFail(alice, 'send', bob, 'Direct send should fail');
  assert.equal(directSend.status, 1);
  assert.match(directSend.stderr, /Unknown recipient/);

  const parked = JSON.parse(run(alice, 'dm', bob, 'Wait for you to return', '--id', 'msg-parked-2'));
  assert.equal(parked.delivery, 'parked');

  const rejoin = JSON.parse(run(bob, 'join'));
  assert.equal(rejoin.address, bob);
  assert.ok(JSON.parse(run('', 'peers')).includes(bob));
  const inboxIds = JSON.parse(run(bob, 'inbox')).map((m) => m.id);
  assert.deepEqual(inboxIds, ['msg-history-1', 'msg-parked-2']);
});

test('room leave removes Antigravity endpoint file entries and cleans hosted receiver / codex turn rows', (t) => {
  const { home, roomHome, env, run } = fixture(t);
  const agyUuid = '4467f7ea-0fe5-467b-879b-26bbd814a3a8';
  const agySession = 'antigravity:' + agyUuid;
  const codexSession = 'codex:ab12cd34-aaaa-4abc-8ccc-123456789abc';

  run(agySession, 'join');
  const registered = registerAntigravityEndpoint(
    agySession,
    roomHome,
    {
      ...env,
      ANTIGRAVITY_CONVERSATION_ID: agyUuid,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:49123',
      ANTIGRAVITY_CSRF_TOKEN: 'secret-token'
    },
    home
  );
  assert.equal(registered, true);
  assert.ok(Object.hasOwn(JSON.parse(readFileSync(agyEndpointsPath(roomHome), 'utf8')), agySession));

  const leftAgy = JSON.parse(run('', 'leave', agySession));
  assert.equal(leftAgy.removed, true);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(agyEndpointsPath(roomHome), 'utf8')), agySession), false);

  run(codexSession, 'activity', 'busy', '--endpoint', 'ws://127.0.0.1:39112', '--turn-id', 'turn-leave-1');
  const receiverRoom = new Room('agy:receiver', roomHome);
  receiverRoom.catalog.receiverConnected(home);
  receiverRoom.close();

  assert.equal(JSON.parse(run('', 'leave', codexSession)).removed, true);
  assert.equal(JSON.parse(run('', 'leave', 'agy')).removed, true);

  const check = new Room(null, roomHome);
  try {
    assert.equal(check.catalog.db.prepare('SELECT count(*) c FROM room_codex_turns').get().c, 0);
    assert.equal(check.catalog.db.prepare('SELECT count(*) c FROM room_hosted_receivers').get().c, 0);
  } finally {
    check.close();
  }
});

test('room leave handles historical lan peers cleanly and allows future lan contact without enrolling them', async (t) => {
  const { roomHome } = fixture(t);
  const local = 'example:local';
  const fp = 'a'.repeat(52);
  const remote = `lan:codex:ab12cd34-aaaa-4abc-8ccc-123456789abc@${fp}`;

  const a = new Room(local, roomHome);
  const b = new Room(remote, roomHome);
  await b.send(local, 'hello over lan', 'lan-msg-1', { noWake: true });
  b.close();

  const res = await a.leave(remote);
  assert.deepEqual(res, { address: remote, removed: true, historyRetained: true });
  assert.deepEqual(a.peers(), [local]);
  assert.deepEqual(a.enrolledSessions(), [local]);

  // Future contact from the same lan peer releases the reservation without enrolling it locally.
  const b2 = new Room(remote, roomHome);
  await b2.send(local, 'hello again', 'lan-msg-2', { noWake: true });
  b2.close();
  assert.ok(a.peers().includes(remote));
  assert.deepEqual(a.enrolledSessions(), [local]);
  a.close();
});

test('room leave validates missing targets, unknown sessions, --as boundaries, Claude rejection and help', (t) => {
  const { run, runFail } = fixture(t);
  assert.match(run('', 'help', 'leave'), /取消登记当前会话或指定会话[\s\S]+room leave \[地址\|名字\]/);
  assert.equal(run('', 'help', 'unregister'), run('', 'help', 'leave'));

  // Missing target outside any session fails clearly.
  const noSession = runFail('', 'leave');
  assert.equal(noSession.status, 1);
  assert.match(noSession.stderr, /Specify a session address or alias/i);

  // Unknown alias or unregistered explicit address fails with human hint.
  const unknown = runFail('', 'leave', 'nonexistent', '--human');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown session: nonexistent/);
  assert.match(unknown.stderr, /查看候选  room who --verbose/);

  const unknownAddr = runFail('', 'leave', 'example:never-joined');
  assert.equal(unknownAddr.status, 1);
  assert.match(unknownAddr.stderr, /Unknown session: example:never-joined/);

  // Never Claude Code invariant (I-1).
  const claude = runFail('', 'leave', 'claude:abc');
  assert.equal(claude.status, 1);
  assert.match(claude.stderr, /excludes Claude Code/);

  // --as cannot spoof another identity inside a native session.
  const spoof = runFail('example:me', 'leave', '--as', 'someone-else');
  assert.equal(spoof.status, 1);
  assert.match(spoof.stderr, /--as cannot replace a native session identity/);

  // Shell --as without positional target unregisters human:<name>.
  run('', 'join', '--as', 'operator');
  assert.deepEqual(JSON.parse(run('', 'leave', '--as', 'operator')), {
    address: 'human:operator',
    removed: true,
    historyRetained: false
  });
});

test('room leave unbinds Lark watches, party memberships, asks and hub targets across all profiles', (t) => {
  const { roomHome, env, run } = fixture(t);
  const codexUuid = '12345678-aaaa-4bbb-8ccc-1234567890ab';
  const target = 'codex:' + codexUuid;
  const keep = 'example:keep';

  run(target, 'join');
  run(target, 'rename', 'duty-codex');
  run(keep, 'join');

  // Seed default lark scope (no profile): watch by full address, party by alias, ask by short id, hub target by full address.
  const defaultEnv = { ...env, ROOM_HOME: roomHome, ROOM_LARK_PROFILE: '' };
  registerWatch({ id: 'om_drop_1', chat: 'oc_chat_1', as: 'user', owner: target, ttlMs: 3_600_000 }, defaultEnv);
  registerWatch({ id: 'om_keep_1', chat: 'oc_chat_2', as: 'user', owner: keep, ttlMs: 3_600_000 }, defaultEnv);
  joinParty({ chat: 'oc_party_1', owner: 'duty-codex', cursor: 10, title: '值班群' }, defaultEnv);
  joinParty({ chat: 'oc_party_keep', owner: keep, cursor: 20, title: '保留群' }, defaultEnv);
  addAsk({ chat: 'oc_party_1', id: 'om_ask_1', owner: 'codex-12345678', at: Date.now(), text: '继续吗' }, defaultEnv);
  configureHub({ enabled: true, ownerOpenId: 'ou_owner', target }, defaultEnv);

  // Seed a named profile scope: watch by alias, party by full address, hub target by alias.
  const workEnv = { ...env, ROOM_HOME: roomHome, ROOM_LARK_PROFILE: 'work2' };
  registerWatch({ id: 'om_work_drop', chat: 'oc_work_1', as: 'bot', owner: 'duty-codex', ttlMs: 3_600_000 }, workEnv);
  joinParty({ chat: 'oc_work_party', owner: target, cursor: 5, title: 'Work2群' }, workEnv);
  configureHub({ enabled: true, ownerOpenId: 'ou_work', target: 'duty-codex' }, workEnv);

  // Unregister the Codex session by its short id from a plain shell.
  const humanOut = run('', 'leave', 'codex-12345678', '--human');
  assert.match(humanOut, /已取消登记\n别名  duty-codex\n地址  codex:12345678-aaaa-4bbb-8ccc-1234567890ab/);
  assert.match(humanOut, /飞书解绑  监听 2 个 · 协作群 2 个 · 待决询问 1 个 · 指挥台默认接单 2 个/);

  // Verify default scope cleaned only the unregistered session and preserved unrelated bindings.
  const defaultState = readState(defaultEnv);
  assert.deepEqual(defaultState.watches.map((w) => w.id), ['om_keep_1']);
  assert.deepEqual(party(defaultState).members.map((m) => m.chat), ['oc_party_keep']);
  assert.equal(party(defaultState).cursors.oc_party_1, undefined);
  assert.equal(party(defaultState).cursors.oc_party_keep, 20);
  assert.deepEqual(party(defaultState).asks, []);
  assert.equal(hubState(defaultState).enabled, true);
  assert.equal(hubState(defaultState).target, null);

  // Verify named profile scope was also cleaned without passing --profile.
  const workState = readState(workEnv);
  assert.deepEqual(workState.watches, []);
  assert.deepEqual(party(workState).members, []);
  assert.equal(party(workState).cursors.oc_work_party, undefined);
  assert.equal(hubState(workState).enabled, true);
  assert.equal(hubState(workState).target, null);
});
