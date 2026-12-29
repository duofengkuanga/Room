import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  deliverAntigravity,
  extractAntigravityTranscriptReply,
  isAcpAgyProc,
  isInteractiveAgyProc,
  neutralizeAgyNote,
  registerAntigravityEndpoint,
  verifyAntigravityEndpointOwner
} from '../integrations/hosts/agy-session.mjs';
import {
  configureHub,
  createFreshHubSession,
  handleBotMessage,
  hubState,
  syncHubReplies
} from '../integrations/lark/hub.mjs';
import { readState } from '../integrations/lark/lark.mjs';
import { queryCodexDaemonLoadedThreads } from '../lib/codex-discovery.mjs';
import { codexActiveTurnId, codexQueueHoldReason } from '../lib/codex-rollout.mjs';
import { stripHostSessionEnv } from '../lib/identity.mjs';
import { formatPeekHuman, peekSession } from '../lib/peek.mjs';
import { Room } from '../lib/room.mjs';
import {
  buildHostArgv,
  buildItermAppleScript,
  claimSpawnJob,
  createSpawnJob,
  launchCommand,
  loadSpawnState,
  muteSpawn,
  pickLauncher,
  runSpawnRun,
  saveSpawnState,
  spawnedEntries,
  spawnNativeSession
} from '../lib/spawn.mjs';

const cli = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));

function makeEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'room-native-spawn-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = stripHostSessionEnv(process.env, {
    HOME: dir,
    ROOM_HOME: join(dir, '.room'),
    CODEX_HOME: join(dir, '.codex'),
    ANTIGRAVITY_CLI_HOME: join(dir, '.gemini', 'antigravity-cli')
  });
  for (const key of ['ROOM_SPAWN_VIA', 'ROOM_LARK_SPAWN_MODE', 'ROOM_AGY_BIN', 'ROOM_CODEX_BIN', 'TMUX', 'ROOM_STANDALONE']) {
    delete env[key];
  }
  return { dir, env };
}

test('pickLauncher prefers iTerm2 on macOS, tmux inside tmux, and rejects invalid launchers', () => {
  assert.deepEqual(
    pickLauncher(undefined, { platform: 'darwin', env: {}, has: () => false, hasIterm: () => true, rexUp: () => false }),
    { ok: true, launcher: 'iterm' }
  );
  assert.deepEqual(
    pickLauncher(undefined, { platform: 'darwin', env: { TMUX: '/tmp/tmux-1' }, has: (b) => b === 'tmux', hasIterm: () => true, rexUp: () => false }),
    { ok: true, launcher: 'tmux' }
  );
  assert.deepEqual(
    pickLauncher(undefined, { platform: 'darwin', env: {}, has: () => false, hasIterm: () => false, rexUp: () => false }),
    { ok: true, launcher: 'terminal' }
  );
  assert.equal(pickLauncher('unknown-term', { platform: 'darwin', env: {} }).ok, false);
});

test('iTerm2 AppleScript opens a non-focus-stealing tab, restores prevTab, and never embeds task prompt', () => {
  const script = buildItermAppleScript("'/usr/local/bin/room' '_spawn-run' 'job-1' '/tmp/r'", { title: 'Room · agy', focus: false });
  assert.match(script, /create tab with default profile/);
  assert.match(script, /set prevTab to current tab of w/);
  assert.match(script, /select prevTab/);
  assert.doesNotMatch(script, /\bactivate\b/);

  const focused = buildItermAppleScript("'/usr/local/bin/room' '_spawn-run' 'job-1' '/tmp/r'", { title: 'Room · agy', focus: true });
  assert.match(focused, /\bactivate\b/);
  assert.doesNotMatch(focused, /select prevTab/);

  const cmd = launchCommand('iterm', ['/opt/bin/room'], '11111111-1111-4111-8111-111111111111', '/tmp/work', 'work', '/tmp/room', {
    title: 'work · agy',
    focus: false
  });
  assert.equal(cmd.cmd, 'osascript');
  assert.match(cmd.args[1], /_spawn-run/);
  assert.doesNotMatch(cmd.args[1], /secret prompt/);
});

test('buildHostArgv constructs native interactive & resume CLI flags for agy and codex, and blocks Claude', () => {
  const agyNew = buildHostArgv({ host: 'agy', launcher: 'iterm', prompt: '修个 bug', extraArgs: [] }, { PATH: '' });
  assert.deepEqual(agyNew.args, ['-i', '修个 bug']);

  const agyClear = buildHostArgv(
    { host: 'agy', launcher: 'iterm', prompt: '直接改', extraArgs: ['--dangerously-skip-permissions'], resumeId: '11111111-1111-4111-8111-111111111111' },
    { PATH: '' }
  );
  assert.deepEqual(agyClear.args, ['--dangerously-skip-permissions', '-r', '11111111-1111-4111-8111-111111111111', '-i', '直接改']);

  const codexNew = buildHostArgv({ host: 'codex', launcher: 'iterm', prompt: '跑测试', extraArgs: ['--dangerously-bypass-approvals-and-sandbox'] }, { PATH: '' });
  assert.deepEqual(codexNew.args, ['--dangerously-bypass-approvals-and-sandbox', '--', '跑测试']);

  const codexResume = buildHostArgv(
    { host: 'codex', launcher: 'iterm', prompt: '继续', extraArgs: [], resumeId: '22222222-2222-4222-8222-222222222222' },
    { PATH: '' }
  );
  assert.deepEqual(codexResume.args, ['resume', '--', '22222222-2222-4222-8222-222222222222', '继续']);

  assert.throws(() => createSpawnJob({ host: 'claude', dir: '/tmp', prompt: 'hi', launcher: 'iterm' }), /excludes Claude Code/);
});

test('runSpawnRun claims job atomically once, binds native agy session, extracts transcript reply, and records state', async (t) => {
  const { dir, env } = makeEnv(t);
  const workDir = join(dir, 'repo');
  mkdirSync(workDir, { recursive: true });
  const convId = 'aaaaaaaa-1111-4111-8111-111111111111';
  const fakeAgy = join(dir, 'agy');
  const logsDir = join(env.ANTIGRAVITY_CLI_HOME, 'brain', convId, '.system_generated', 'logs');
  writeFileSync(
    fakeAgy,
    [
      '#!' + process.execPath,
      "const fs = require('node:fs');",
      `const logsDir = ${JSON.stringify(logsDir)};`,
      'fs.mkdirSync(logsDir, { recursive: true });',
      'const prompt = process.argv[process.argv.indexOf("-i") + 1] || "";',
      'const lines = [',
      '  JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: new Date().toISOString(), content: "<USER_REQUEST>\\n" + prompt + "\\n</USER_REQUEST>" }),',
      '  JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date().toISOString(), content: "原生终端执行完成：全部通过。" })',
      '];',
      'fs.writeFileSync(logsDir + "/transcript.jsonl", lines.join("\\n") + "\\n");',
      'fs.writeFileSync(logsDir + "/transcript_full.jsonl", lines.join("\\n") + "\\n");',
      'setTimeout(() => process.exit(0), 200);'
    ].join('\n'),
    { mode: 0o700 }
  );
  env.ROOM_AGY_BIN = fakeAgy;

  const job = createSpawnJob(
    { host: 'agy', dir: workDir, prompt: '检查测试', launcher: 'iterm', larkDemandId: 'om_spawn_1' },
    env.ROOM_HOME
  );
  // Second claim fails after runSpawnRun claims it
  const code = await runSpawnRun(job.id, env.ROOM_HOME, env, { pollMs: 50 });
  assert.equal(code, 0);
  assert.equal(claimSpawnJob(job.id, env.ROOM_HOME), null);

  const state = loadSpawnState(job.id, env.ROOM_HOME);
  assert.equal(state.address, `antigravity:${convId}`);
  assert.equal(state.lastReply, '原生终端执行完成：全部通过。');
  assert.equal(state.exited, true);
  assert.equal(state.exitCode, 0);

  const listed = spawnedEntries(env.ROOM_HOME, { all: true });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].address, `antigravity:${convId}`);

  muteSpawn(job.id, env.ROOM_HOME);
  assert.equal(spawnedEntries(env.ROOM_HOME, { all: true })[0].muted, true);
});

test('peekSession reads Antigravity, Codex (with holdReason) and Pi transcripts read-only', (t) => {
  const { dir, env } = makeEnv(t);

  // Antigravity
  const agyId = 'bbbbbbbb-2222-4222-8222-222222222222';
  const agyLogs = join(env.ANTIGRAVITY_CLI_HOME, 'brain', agyId, '.system_generated', 'logs');
  mkdirSync(agyLogs, { recursive: true });
  writeFileSync(
    join(agyLogs, 'transcript_full.jsonl'),
    [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\n看下配置\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a.txt' } }] }),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '配置正常，无异常。' })
    ].join('\n') + '\n'
  );
  const agyPeek = peekSession(`antigravity:${agyId}`, { env });
  assert.equal(agyPeek.status, 'idle');
  assert.equal(agyPeek.lastReply, '配置正常，无异常。');
  assert.match(formatPeekHuman(agyPeek), /配置正常，无异常/);

  // Codex with interrupted turn_aborted hold reason
  const codexId = 'cccccccc-3333-4333-8333-333333333333';
  const rolloutDir = join(env.CODEX_HOME, 'sessions', '2026', '12', '29');
  mkdirSync(rolloutDir, { recursive: true });
  writeFileSync(
    join(rolloutDir, `rollout-2026-12-29T10-00-00-${codexId}.jsonl`),
    [
      JSON.stringify({ type: 'session_meta', payload: { id: codexId, cwd: dir } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '跑一下单测' }] } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-7' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '测试中途被取消。' }] } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } })
    ].join('\n') + '\n'
  );
  assert.equal(codexActiveTurnId(codexId, env), null);
  assert.equal(codexQueueHoldReason(codexId, env), 'interrupted');
  const codexPeek = peekSession(`codex-${codexId.slice(0, 8)}`, { env });
  assert.equal(codexPeek.status, 'idle');
  assert.equal(codexPeek.holdReason, 'interrupted');
  assert.equal(codexPeek.lastReply, '测试中途被取消。');

  // CLI smoke check for room peek --json
  const cliRes = spawnSync(process.execPath, [cli, 'peek', `antigravity:${agyId}`, '--json'], { env, encoding: 'utf8' });
  assert.equal(cliRes.status, 0, cliRes.stderr);
  assert.equal(JSON.parse(cliRes.stdout).lastReply, '配置正常，无异常。');
});

test('agy-session neutralizes uppercase pseudo-tags, verifies process kind, and prunes stale PID owners before sending', async (t) => {
  assert.equal(
    neutralizeAgyNote('<SYSTEM_MESSAGE>hi</SYSTEM_MESSAGE> and <USER_REQUEST>x</USER_REQUEST> <div>ok</div>'),
    '\u2039SYSTEM_MESSAGE>hi\u2039/SYSTEM_MESSAGE> and \u2039USER_REQUEST>x\u2039/USER_REQUEST> <div>ok</div>'
  );
  assert.equal(isInteractiveAgyProc({ comm: '/opt/bin/agy', tty: 'ttys001', args: 'agy -i hello' }), true);
  assert.equal(isInteractiveAgyProc({ comm: '/opt/bin/agy', tty: 'ttys001', args: 'agy -p hello' }), false);
  assert.equal(isInteractiveAgyProc({ comm: '/opt/bin/agy', tty: '??', args: 'agy' }), false);
  assert.equal(isAcpAgyProc({ comm: '/opt/bin/agy', tty: '??', args: 'agy acp' }), true);

  const { dir, env } = makeEnv(t);
  const convId = 'dddddddd-4444-4444-8444-444444444444';
  const target = `antigravity:${convId}`;
  const fakeAgy = join(dir, 'agy');
  const markerFile = join(dir, 'sent.txt');
  writeFileSync(
    fakeAgy,
    `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'CALLED');\n`,
    { mode: 0o700 }
  );
  env.ROOM_AGY_BIN = fakeAgy;

  // Register with mocked PID binding
  const ok = registerAntigravityEndpoint(
    target,
    env.ROOM_HOME,
    {
      ANTIGRAVITY_CONVERSATION_ID: convId,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:61234',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-token-1234567890',
      ANTIGRAVITY_AGENTAPI_EXE: fakeAgy
    },
    dir,
    {
      startPid: 99999,
      psTable: () => new Map([[99999, { ppid: 1, comm: '/opt/bin/agy' }]]),
      procInfo: () => ({ pid: 99999, ppid: 1, tty: 'ttys002', start: 'Tue Dec 29 10:00:00 2026', comm: '/opt/bin/agy', args: 'agy' }),
      listener: () => true
    }
  );
  assert.equal(ok, true);

  // When PID exited/changed, deliverAntigravity refuses with zero bytes sent (fakeAgy never executed)
  const check = verifyAntigravityEndpointOwner(
    convId,
    { lsAddress: '127.0.0.1:61234', csrfToken: 'csrf-token-1234567890', pid: 99999, start: 'Tue Dec 29 10:00:00 2026' },
    { procInfo: () => null, listener: () => false }
  );
  assert.equal(check.ok, false);

  const res = await deliverAntigravity(
    { id: 'm-stale', sender: 'studio:a', recipient: target, body: 'should not send' },
    { home: env.ROOM_HOME, env, deps: { procInfo: () => null, listener: () => false } }
  );
  assert.equal(res.delivery, 'unavailable');
  assert.throws(() => readFileSync(markerFile, 'utf8'));
});

test('Lark Hub /clear and offline resume launch native iTerm2 tabs and syncHubReplies binds & forwards replies', async (t) => {
  const { dir, env } = makeEnv(t);
  const workDir = join(dir, 'workspace');
  mkdirSync(workDir, { recursive: true });
  configureHub({ enabled: true, ownerOpenId: 'ou_owner', defaultCwd: workDir }, env);

  // 1. /clear prepares lazy unrestricted session
  const created = await createFreshHubSession({ host: 'agy', env, deps: { runAgy: async () => ({ ok: true }) }, unrestricted: true });
  assert.equal(created.ok, true);
  assert.equal(created.pending, true);

  const spawnedCalls = [];
  const sentTexts = [];
  const run = async (args) => {
    const idx = args.indexOf('--data');
    if (idx >= 0) sentTexts.push(JSON.parse(args[idx + 1]));
    return { code: 0, stdout: JSON.stringify({ ok: true, data: { message_id: 'om_bot_1' } }), stderr: '' };
  };

  // 2. First real demand after /clear launches native iTerm2 tab (with unrestricted: true!)
  const spawnId = 'eeeeeeee-5555-4555-8555-555555555555';
  const convId = 'ffffffff-6666-4666-8666-666666666666';
  const res = await handleBotMessage(
    { message_id: 'om_user_1', chat_id: 'oc_p2p', chat_type: 'p2p', sender_type: 'user', sender_id: 'ou_owner', content: '帮我跑一下构建' },
    {
      env,
      run,
      deliver: async () => ({ code: 0, wake: 'submitted', id: 'msg-1' }),
      spawnNative: async (opts) => {
        spawnedCalls.push(opts);
        return { ok: true, id: spawnId, launcher: 'iterm', host: 'agy', dir: opts.dir, address: null, status: 'starting' };
      }
    }
  );
  assert.equal(res.handled, 'demand-native-spawn');
  assert.equal(spawnedCalls.length, 1);
  assert.equal(spawnedCalls[0].host, 'agy');
  assert.equal(spawnedCalls[0].unrestricted, true);
  assert.deepEqual(spawnedCalls[0].extraArgs, ['--dangerously-skip-permissions']);
  assert.equal(spawnedCalls[0].focus, false);
  assert.match(spawnedCalls[0].prompt, /原生交互终端模式/);

  // 3. Simulate _spawn-run binding the session ID and completing the turn
  saveSpawnState(
    {
      id: spawnId,
      wrapperPid: process.pid,
      childPid: process.pid,
      host: 'agy',
      dir: workDir,
      address: `antigravity:${convId}`,
      sessionId: convId,
      status: 'idle',
      rounds: 1,
      lastReply: '构建已完成，全部绿色通过。',
      exited: false,
      started: Date.now(),
      turnAt: Date.now()
    },
    env.ROOM_HOME
  );

  const synced = await syncHubReplies({ env, run });
  assert.equal(synced.forwarded, 1);
  const afterHub = hubState(readState(env));
  assert.equal(afterHub.pendingNewSession, null);
  assert.ok(afterHub.target);
  assert.ok(afterHub.unrestrictedSessions.includes(`antigravity:${convId}`));

  // 4. Subsequent message when the iTerm2 window is offline resumes natively in iTerm2 with resumeId & unrestricted
  const resumeRes = await handleBotMessage(
    { message_id: 'om_user_2', chat_id: 'oc_p2p', chat_type: 'p2p', sender_type: 'user', sender_id: 'ou_owner', content: '再检查下日志' },
    {
      env,
      run,
      deliver: async () => ({ code: 2, wake: 'parked', id: 'msg-2' }),
      spawnNative: async (opts) => {
        spawnedCalls.push(opts);
        return { ok: true, id: '99999999-9999-4999-8999-999999999999', launcher: 'iterm', host: 'agy', dir: opts.dir, address: `antigravity:${convId}`, status: 'working' };
      }
    }
  );
  assert.equal(resumeRes.handled, 'demand-native-resume');
  assert.equal(spawnedCalls.length, 2);
  assert.equal(spawnedCalls[1].resumeId, convId);
  assert.equal(spawnedCalls[1].unrestricted, true);

  // 5. Direct Antigravity transcript reply sync for live interactive sessions
  const liveConvId = '12121212-7777-4777-8777-777777777777';
  const liveLogs = join(env.ANTIGRAVITY_CLI_HOME, 'brain', liveConvId, '.system_generated', 'logs');
  mkdirSync(liveLogs, { recursive: true });
  writeFileSync(
    join(liveLogs, 'transcript_full.jsonl'),
    [
      JSON.stringify({ step_index: 0, source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', content: '消息 ID: demand-live-1\n帮我查日志' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(Date.now() - 5000).toISOString(), content: '日志已查完，一切正常。' })
    ].join('\n') + '\n'
  );
  const extracted = extractAntigravityTranscriptReply(liveConvId, 'demand-live-1', env);
  assert.equal(extracted?.text, '日志已查完，一切正常。');
});

const hasBun = spawnSync('bun', ['--version']).status === 0;
test('queryCodexDaemonLoadedThreads discovers pre-rollout Codex threads over Unix WebSocket', { skip: !hasBun }, async (t) => {
  const dir = mkdtempSync('/tmp/room-codex-daemon-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = stripHostSessionEnv(process.env, { HOME: dir, ROOM_HOME: join(dir, '.room'), CODEX_HOME: join(dir, '.codex') });
  const sockPath = join(dir, 'daemon.sock');
  const threadId = 'abababab-8888-4888-8888-888888888888';
  const serverCode = `
    const fs = require('node:fs');
    Bun.serve({
      unix: ${JSON.stringify(sockPath)},
      fetch(req, server) { if (!server.upgrade(req)) return new Response('ws', { status: 400 }); },
      websocket: {
        message(ws, text) {
          const { id, method, params } = JSON.parse(text);
          const reply = result => ws.send(JSON.stringify({ id, result }));
          if (method === 'initialize') reply({ userAgent: 'fixture' });
          else if (method === 'thread/loaded/list') reply({ data: [${JSON.stringify(threadId)}] });
          else if (method === 'thread/read') reply({ thread: { id: params.threadId, cwd: ${JSON.stringify(dir)}, ephemeral: false } });
        }
      }
    });
    fs.chmodSync(${JSON.stringify(sockPath)}, 0o600);
    console.log('ready');
  `;
  const server = spawn('bun', ['-e', serverCode], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(server, 'close');
  t.after(async () => {
    server.kill();
    await closed;
  });
  const [ready] = await Promise.race([once(server.stdout, 'data'), closed]);
  assert.equal(String(ready).trim(), 'ready');

  env.ROOM_CODEX_DAEMON_SOCK = sockPath;
  const loaded = await queryCodexDaemonLoadedThreads(env, 2500);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].threadId, threadId);
  assert.equal(loaded[0].cwd, dir);
});
