import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { stripHostSessionEnv } from '../lib/identity.mjs';
import { formatRoster } from '../lib/session-output.mjs';
import { DatabaseSync } from '../lib/sqlite.mjs';

const cli = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));
const thread = 'ab12cd34-aaaa-4abc-8ccc-123456789abc';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'room-session-output-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const env = stripHostSessionEnv(process.env, {
    HOME: home,
    ROOM_HOME: join(home, '.room'),
    CODEX_HOME: join(home, '.codex'),
    GROK_HOME: join(home, '.grok'),
    GROK_LEADER_SOCKET: '',
    ANTIGRAVITY_LS_ADDRESS: '',
    ANTIGRAVITY_CSRF_TOKEN: '',
    ANTIGRAVITY_AGENTAPI_EXE: ''
  });
  const run = (session, ...args) => execFileSync(process.execPath, [cli, ...args], {
    cwd:home, encoding:'utf8', env:{
      ...env,
      ROOM_SESSION:session,
      CODEX_THREAD_ID:session.startsWith('codex:') ? thread : '',
      ANTIGRAVITY_CONVERSATION_ID:session.startsWith('antigravity:') ? session.slice(12) : ''
    },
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

  // Default roster groups active/registered peers, hides internal bridges, and shows titles + projects
  const cluttered = [
    { id: 'codex-1', host: 'codex', address: 'codex:1', status: 'offline', active: false },
    { id: 'codex-2', host: 'codex', address: 'codex:2', status: 'offline', active: false },
    { id: 'agy-receiver', host: 'agy', address: 'agy:receiver', status: 'offline', active: false },
    { id: 'agy-live', name: 'roomtest', host: 'antigravity', address: 'antigravity:1', status: 'available', active: true, project: 'Room', title: '排查 agy 对接错误' },
    { id: 'codex-named', name: 'duty', host: 'codex', address: 'codex:3', status: 'offline', active: false, project: 'Billing', title: '每日巡检' },
    { id: 'bridge-lark', host: 'bridge', session: 'lark', address: 'bridge:lark', status: 'registered', active: false }
  ];
  const compact = formatRoster(cluttered, undefined, false);
  assert.match(compact, /本机名册  5 个会话 · 1 个活跃/);
  assert.match(compact, /在线活跃 \(1\)[\s\S]+● roomtest\n    标题  排查 agy 对接错误[\s\S]+项目  Room/);
  assert.match(compact, /已登记 \(1\)[\s\S]+○ duty\n    标题  每日巡检[\s\S]+项目  Billing/);
  assert.match(compact, /离线历史 \(3\)  codex 2 · agy 1（room who --verbose 查看全部）/);
  assert.doesNotMatch(compact, /codex-1|codex-2|bridge-lark/);

  const expanded = formatRoster(cluttered, undefined, true);
  assert.match(expanded, /离线历史 \(3\)[\s\S]+codex-1[\s\S]+codex-2/);
  assert.match(expanded, /内部桥接 \(1\)[\s\S]+bridge-lark  飞书消息桥接（内部发件通道，非对话会话）/);
});

test('room sessions enriches antigravity and codex sessions with titles and registered project names', t => {
  const { env, run } = fixture(t);
  const agyId = '4467f7ea-0fe5-467b-879b-26bbd814a3a8';
  const projectDir = join(env.HOME, 'DemoProject');
  mkdirSync(projectDir, { recursive: true });

  // Seed Antigravity conversation_summaries.db
  const agyDataDir = join(env.HOME, '.gemini', 'antigravity-cli');
  mkdirSync(agyDataDir, { recursive: true });
  const agyDb = new DatabaseSync(join(agyDataDir, 'conversation_summaries.db'));
  agyDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT '[]'
    );
  `);
  agyDb
    .prepare('INSERT INTO conversation_summaries(conversation_id, title, preview, workspace_uris) VALUES(?, ?, ?, ?)')
    .run(agyId, '排查飞书对接问题', 'fallback preview', JSON.stringify(['file://' + projectDir]));
  agyDb.close();

  // Seed Codex session_index.jsonl
  mkdirSync(env.CODEX_HOME, { recursive: true });
  writeFileSync(
    join(env.CODEX_HOME, 'session_index.jsonl'),
    [
      JSON.stringify({ id: thread, thread_name: '旧标题' }),
      JSON.stringify({ id: thread, thread_name: '修复审批卡刷新' })
    ].join('\n') + '\n'
  );

  // Register sessions (including internal bridge:lark)
  run(`antigravity:${agyId}`, 'join');
  run(`codex:${thread}`, 'join');
  run('bridge:lark', 'join');

  const out = run('', 'sessions', '--human');
  assert.match(out, /本机名册  2 个会话 · 0 个活跃/);
  assert.match(out, /antigravity-4467f7ea\n    标题  排查飞书对接问题\n    antigravity · 已登记 · 活跃未确认\n    项目  DemoProject/);
  assert.match(out, /codex-ab12cd34\n    标题  修复审批卡刷新\n    codex · 已登记 · 活跃未确认/);
  assert.doesNotMatch(out, /bridge-lark/);

  const verbose = run('', 'sessions', '--human', '--verbose');
  assert.match(verbose, /内部桥接 \(1\)[\s\S]+bridge-lark/);

  // Backslashes are not double-escaped and emoji titles truncate on codepoint boundaries
  const agyId2 = '5567f7ea-0fe5-467b-879b-26bbd814a3a8';
  const agyId3 = '6667f7ea-0fe5-467b-879b-26bbd814a3a8';
  const longEmoji = 'a\\b ' + '😀'.repeat(70);
  const agyDb2 = new DatabaseSync(join(agyDataDir, 'conversation_summaries.db'));
  agyDb2
    .prepare('INSERT INTO conversation_summaries(conversation_id, title, preview, workspace_uris) VALUES(?, ?, ?, ?)')
    .run(agyId2, longEmoji, '', '[]');
  agyDb2
    .prepare('INSERT INTO conversation_summaries(conversation_id, title, preview, workspace_uris) VALUES(?, ?, ?, ?)')
    .run(agyId3, '', '排查打包报错\n\n[飞书 Bot 派单 · 消息 om_1] 请直接处理并输出最终答复', '[]');
  agyDb2.close();
  run(`antigravity:${agyId2}`, 'join');
  run(`antigravity:${agyId3}`, 'join');
  const jsonEntries = JSON.parse(run('', 'sessions', '--json')).entries;
  assert.equal(jsonEntries.find((e) => e.address === `antigravity:${agyId3}`)?.title, '排查打包报错');
  const entry2 = jsonEntries.find(e => e.address === `antigravity:${agyId2}`);
  assert.ok(entry2.title.startsWith('a\\b 😀'));
  assert.ok(!entry2.title.includes('\\\\'), 'JSON title must not be pre-escaped');
  assert.ok(!entry2.title.includes('\uFFFD'), 'emoji truncation must not split surrogate pairs');
});
