import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatRoster } from '../lib/session-output.mjs';

const cli = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));
const thread = 'ab12cd34-aaaa-4abc-8ccc-123456789abc';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'room-session-output-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const env = {
    ...process.env, HOME:home, ROOM_HOME:join(home,'.room'), CODEX_HOME:join(home,'.codex'),
    GROK_HOME:join(home,'.grok'), GROK_LEADER_SOCKET:'', CODEX_THREAD_ID:'', GROK_SESSION_ID:'',
    PI_SESSION_ID:'', HERMES_SESSION_ID:'', ANTIGRAVITY_CONVERSATION_ID:'', ROOM_VIA:'',
  };
  const run = (session, ...args) => execFileSync(process.execPath, [cli, ...args], {
    cwd:home, encoding:'utf8', env:{...env, ROOM_SESSION:session, CODEX_THREAD_ID:session.startsWith('codex:') ? thread : ''},
  }).trim();
  return {env, run};
}

test('session and identity commands format local records and preserve their machine contracts', t => {
  const {run} = fixture(t);
  const self = 'example:reader';
  assert.deepEqual(JSON.parse(run(self, 'join')), {address:self});
  assert.match(run(self, 'join', '--human'), /会话已登记\n地址  example:reader/);
  assert.match(run(self, 'rename', 'reader', '--human'), /已设置会话别名\n别名  reader\n地址  example:reader/);
  assert.match(run(self, 'whoami', '--human'), /当前会话\n别名  reader\n地址  example:reader/);
  assert.deepEqual(JSON.parse(run(self, 'peers')), [self]);
  assert.match(run(self, 'peers', '--human'), /example:reader（自己）/);

  const who = run(self, 'who', '--human');
  assert.equal(run(self, 'sessions', '--human'), who);
  assert.match(who, /1 个会话 · 0 个活跃/);
  assert.match(who, /reader（自己）[\s\S]+已登记 · 活跃未确认/);
  assert.ok(!who.includes(self));
  assert.ok(run(self, 'who', '--human', '--verbose').includes(self));
  assert.match(run(self, 'who', '--lan', '--human'), /暂无配对设备/);
  const plain = JSON.parse(run(self, 'who'));
  assert.ok(Array.isArray(plain));
  assert.deepEqual(JSON.parse(run(self, 'who', '--human', '--json')), {entries:plain});
  assert.deepEqual(JSON.parse(run(self, 'who', '--lan')), {entries:plain, peers:[]});
  assert.match(run(self, 'rename', '--clear', '--human'), /已清除会话别名\n地址  example:reader/);
});

test('activity, idle notices and historical records describe distinct pieces of evidence', t => {
  const {env, run} = fixture(t);
  const target = 'example:worker';
  assert.match(run(target, 'activity', 'busy', '--human'), /已上报忙碌\n会话  example:worker/);
  assert.match(run('example:reader', 'notify-when-idle', target, '--human'), /已订阅空闲通知\n目标  example:worker/);
  assert.deepEqual(JSON.parse(run(target, 'activity', 'idle')), {address:target, status:'idle'});
  assert.match(run('example:reader', 'notify-when-idle', target, '--human'), /已保存状态通知[\s\S]*已知状态  空闲\n通知 ID  [\da-f-]+/);

  const turn = run('codex:' + thread, 'activity', 'busy', '--endpoint', 'ws://127.0.0.1:39112', '--turn-id', 'turn-2', '--human');
  assert.match(turn, /已登记忙碌回合[\s\S]+回合  turn-2\n授权到期/);
  assert.ok(!turn.includes('ws://'));
  const dir = join(env.CODEX_HOME, 'sessions', '2026', '12', '03');
  mkdirSync(dir, {recursive:true});
  writeFileSync(join(dir, 'rollout-2026-12-03T10-15-00-' + thread + '.jsonl'), '');
  assert.match(run('', 'codex-sessions', '--human'), /Codex 历史记录  1 条[\s\S]+记录时间/);
  assert.equal(JSON.parse(run('', 'codex-sessions', '--json', '--human'))[0].threadId, thread);
});

test('rosters mark stale observations, escape untrusted text and keep remote devices separate', () => {
  const locals = [
    {id:'pi-a',host:'pi',address:'pi:a',status:'busy',active:true,project:'App',cwd:'/tmp/\x1b[2JApp'},
    {id:'grok-b',host:'grok',address:'grok:b',status:'idle',active:false},
  ];
  const devices = [
    {peer:'office', entries:[{address:'pi:a@office',kind:'pi',label:'a\nforged',status:'idle'}], truncated:true},
    {peer:'laptop', error:'trust-used-up'},
  ];
  const report = formatRoster(locals, devices, true);
  assert.match(report, /活跃 · 忙碌\n    项目  App/);
  assert.match(report, /活跃未确认 · 上次记录为空闲/);
  assert.match(report, /局域网设备  office[\s\S]+pi:a@office[\s\S]+部分会话[\s\S]+局域网设备  laptop[\s\S]+次数已用尽/);
  assert.doesNotMatch(report, /\x1b|a\nforged/);

  // Default roster groups active/registered peers and collapses unnamed offline history
  const cluttered = [
    { id: 'codex-1', host: 'codex', address: 'codex:1', status: 'offline', active: false },
    { id: 'codex-2', host: 'codex', address: 'codex:2', status: 'offline', active: false },
    { id: 'agy-receiver', host: 'agy', address: 'agy:receiver', status: 'offline', active: false },
    { id: 'agy-live', name: 'roomtest', host: 'antigravity', address: 'antigravity:1', status: 'available', active: true, project: 'Room' },
    { id: 'codex-named', name: 'duty', host: 'codex', address: 'codex:3', status: 'offline', active: false }
  ];
  const compact = formatRoster(cluttered, undefined, false);
  assert.match(compact, /在线活跃 \(1\)[\s\S]+● roomtest/);
  assert.match(compact, /已登记 \(1\)[\s\S]+○ duty/);
  assert.match(compact, /离线历史 \(3\)  codex 2 · agy 1（room who --verbose 查看全部）/);
  assert.doesNotMatch(compact, /codex-1|codex-2/);

  const expanded = formatRoster(cluttered, undefined, true);
  assert.match(expanded, /离线历史 \(3\)[\s\S]+codex-1[\s\S]+codex-2/);
});
