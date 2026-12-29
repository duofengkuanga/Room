import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  ensureCodexRoomWritable,
  extractCodexRolloutReply,
  extractLatestCodexTurnUserText,
  findCodexRolloutPath,
  inspectCodexSandboxConfig,
  readCodexRolloutCwd
} from '../lib/codex-rollout.mjs';
import { formatDoctor } from '../lib/doctor-output.mjs';
import {
  buildAgyInterventionSpec,
  buildCodexInterventionSpec,
  cancelIntervention,
  createIntervention,
  drainAgyInjects,
  enqueueAgyInject,
  formatAgyHookDecision,
  formatCodexHookDecision,
  formatHostTurnError,
  getAwayMode,
  getIntervention,
  handleAgyInvocationHook,
  handleAgyStopHook,
  handleCodexStopHook,
  installAgyGateHook,
  installCodexGateHook,
  isAgyGateHookInstalled,
  isAutoAllowAgyRoomCommand,
  isRemoteSession,
  isSafeLocalRoomCommand,
  listInterventions,
  markRemoteSession,
  resolveIntervention,
  setAwayMode,
  shouldInterceptGate,
  waitIntervention
} from '../lib/gate.mjs';
import { stripHostSessionEnv } from '../lib/identity.mjs';
import { doctor } from '../lib/maintenance.mjs';
import { Room } from '../lib/room.mjs';
import {
  buildAgentReplyCard,
  buildApprovalCard,
  buildHubWhoCard,
  configureHub,
  createFreshHubSession,
  handleBotMessage,
  handleCardAction,
  hubState,
  parseAgyPrintResponse,
  parseCodexExecResponse,
  parseCustomGateReply,
  parseDemandRouting,
  resolveHubTarget,
  runAgyConversation,
  runCodexConversation,
  shouldRenderReplyAsCard,
  splitBotText,
  syncApprovalCard,
  syncHubReplies
} from '../integrations/lark/hub.mjs';
import { createServer } from 'node:http';
import { registerAntigravityEndpoint } from '../integrations/hosts/agy-session.mjs';
import { readState } from '../integrations/lark/lark.mjs';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));

function makeTempEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'room-gate-hub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clean = stripHostSessionEnv(process.env, {
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, '.config'),
    CODEX_HOME: join(dir, '.codex'),
    ROOM_HOME: join(dir, '.room'),
    ROOM_SESSION: 'sample:worker',
    ROOM_LARK_SPAWN_MODE: 'headless'
  });
  for (const key of [
    'ROOM_LARK_PROFILE',
    'ROOM_LARK_CLI',
    'ROOM_LARK_EXT',
    'ROOM_LARK_ACK_EMOJI',
    'ROOM_GATE_MODE',
    'ROOM_GATE_FORCE_ACTIVE',
    'ROOM_AGY_BIN',
    'ROOM_CODEX_BIN',
    'ROOM_STANDALONE'
  ]) {
    delete clean[key];
  }
  return clean;
}

test('gate lifecycle: permanent pending, idempotent resolve, cancel, and wait wake', async (t) => {
  const env = makeTempEnv(t);
  const item = createIntervention(
    {
      kind: 'approval',
      host: 'agy',
      session: 'antigravity:test-1',
      project: 'Room',
      toolName: 'run_command',
      title: '提权执行：Git push',
      detail: 'git push origin main'
    },
    env
  );
  assert.equal(item.id, 'G-1');
  assert.equal(item.status, 'pending');
  assert.equal(listInterventions({}, env).length, 1);

  const waitPromise = waitIntervention(item.id, { timeoutMs: 5000, pollMs: 50 }, env);
  setTimeout(() => {
    resolveIntervention(item.id, { decision: 'allow', resolvedBy: 'ou_owner' }, env);
  }, 120);

  const waited = await waitPromise;
  assert.equal(waited.status, 'resolved');
  assert.equal(waited.item.decision, 'allow');
  assert.equal(waited.item.resolvedBy, 'ou_owner');

  // Second resolve is idempotent
  const second = resolveIntervention(item.id, { decision: 'deny', resolvedBy: 'ou_owner' }, env);
  assert.equal(second.changed, false);
  assert.equal(second.item.decision, 'allow');

  // Cancel pending item
  const item2 = createIntervention({ kind: 'question', host: 'agy', title: '选方案', options: ['A', 'B'] }, env);
  assert.equal(item2.id, 'G-2');
  const cancelled = cancelIntervention('2', env);
  assert.equal(cancelled.changed, true);
  assert.equal(getIntervention('G-2', env).status, 'cancelled');
});

test('agy PreToolUse hook ignores normal tools, intercepts ask_question & BypassSandbox, and installs hooks.json cleanly', async (t) => {
  const env = makeTempEnv(t);

  // Normal sandboxed run_command and safe read/write/edit inside workspace or /tmp are ignored
  assert.equal(
    buildAgyInterventionSpec({ toolCall: { name: 'run_command', args: { CommandLine: 'ls -la', BypassSandbox: false } } }, env),
    null
  );
  assert.equal(buildAgyInterventionSpec({ toolCall: { name: 'read_file', args: { Path: '/tmp/a' } } }, env), null);
  assert.equal(
    buildAgyInterventionSpec(
      {
        cwd: '/Users/me/work/fe-mall',
        workspacePaths: ['/Users/me/work/fe-mall'],
        toolCall: { name: 'read_file', args: { Path: join(env.HOME, '.gemini', 'config', 'skills', 'demo', 'SKILL.md') } }
      },
      env
    ),
    null
  );
  assert.equal(
    buildAgyInterventionSpec(
      {
        cwd: '/Users/me/work/fe-mall',
        workspacePaths: ['/Users/me/work/fe-mall'],
        toolCall: { name: 'edit_file', args: { Path: '/Users/me/work/fe-mall/src/index.js' } }
      },
      env
    ),
    null
  );

  // Protected read_file and out-of-workspace write_file / edit_file -> Feishu approval
  const protectedReadSpec = buildAgyInterventionSpec(
    {
      conversationId: 'conv-1',
      cwd: '/Users/me/work/fe-mall',
      workspacePaths: ['/Users/me/work/fe-mall'],
      lastUserInput: '检查对接状态',
      toolCall: { name: 'read_file', args: { Path: join(env.HOME, '.gemini', 'config', 'hooks.json') } }
    },
    env
  );
  assert.equal(protectedReadSpec.kind, 'approval');
  assert.equal(protectedReadSpec.toolName, 'read_file');
  assert.match(protectedReadSpec.title, /读取受保护文件：hooks\.json/);

  const outsideWriteSpec = buildAgyInterventionSpec(
    {
      conversationId: 'conv-1',
      cwd: '/Users/me/work/fe-mall',
      workspacePaths: ['/Users/me/work/fe-mall'],
      toolCall: { name: 'write_file', args: { Path: '/Users/me/other/notes.md' } }
    },
    env
  );
  assert.equal(outsideWriteSpec.kind, 'approval');
  assert.equal(outsideWriteSpec.toolName, 'write_file');
  assert.match(outsideWriteSpec.title, /写入工作区外文件：notes\.md/);

  const envEditSpec = buildAgyInterventionSpec(
    {
      conversationId: 'conv-1',
      cwd: '/Users/me/work/fe-mall',
      workspacePaths: ['/Users/me/work/fe-mall'],
      toolCall: { name: 'edit_file', args: { Path: '/Users/me/work/fe-mall/.env' } }
    },
    env
  );
  assert.equal(envEditSpec.kind, 'approval');
  assert.match(envEditSpec.title, /修改受保护文件：\.env/);

  // BypassSandbox: true -> approval (captures lastUserInput as context, timeout falls back to ask)
  const approvalSpec = buildAgyInterventionSpec({
    conversationId: 'conv-1',
    cwd: '/Users/me/work/fe-mall',
    lastUserInput: '帮我把热修推到 main',
    toolCall: { name: 'run_command', args: { CommandLine: 'git push origin main', BypassSandbox: true, toolSummary: 'Push main' } }
  });
  assert.equal(approvalSpec.kind, 'approval');
  assert.equal(approvalSpec.project, 'fe-mall');
  assert.equal(approvalSpec.session, 'antigravity:conv-1');
  assert.equal(approvalSpec.context, '帮我把热修推到 main');
  assert.equal(formatAgyHookDecision(approvalSpec, { status: 'resolved', item: { id: 'G-1', decision: 'allow' } }).decision, 'allow');
  assert.equal(formatAgyHookDecision(approvalSpec, { status: 'timeout', item: { id: 'G-1' } }).decision, 'ask');

  // ask_question -> question
  const askSpec = buildAgyInterventionSpec({
    conversationId: 'conv-1',
    cwd: '/Users/me/work/fe-mall',
    toolCall: {
      name: 'ask_question',
      args: { questions: [{ question: '未登录怎么提示？', options: ['跳登录页', '弹 Toast'] }] }
    }
  });
  assert.equal(askSpec.kind, 'question');
  assert.equal(askSpec.options.length, 2);
  const askDecision = formatAgyHookDecision(askSpec, { status: 'resolved', item: { id: 'G-2', decision: 'answer', answer: '弹 Toast' } });
  assert.equal(askDecision.decision, 'deny');
  assert.match(askDecision.reason, /弹 Toast/);

  // Away=off passes through immediately without creating an intervention
  assert.equal(getAwayMode(env), false);
  const passProc = spawn(process.execPath, [cli, 'gate', 'hook', 'agy'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let passOut = '';
  passProc.stdout.on('data', (c) => (passOut += c.toString('utf8')));
  passProc.stdin.end(
    JSON.stringify({
      conversationId: 'conv-local',
      cwd: '/Users/me/work/Room',
      toolCall: { name: 'run_command', args: { CommandLine: 'npm publish', BypassSandbox: true } }
    })
  );
  assert.equal(await new Promise((r) => passProc.on('close', r)), 0);
  assert.equal(passOut.trim(), '{}');
  assert.equal(listInterventions({}, env).length, 0);

  // Away=on but hub daemon offline ALSO fails open immediately (never hangs)
  setAwayMode(true, env);
  assert.equal(shouldInterceptGate('antigravity:conv-local', env).reason, 'hub-offline');
  const offlineProc = spawn(process.execPath, [cli, 'gate', 'hook', 'agy'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let offlineOut = '';
  offlineProc.stdout.on('data', (c) => (offlineOut += c.toString('utf8')));
  offlineProc.stdin.end(
    JSON.stringify({
      conversationId: 'conv-local',
      cwd: '/Users/me/work/Room',
      toolCall: { name: 'run_command', args: { CommandLine: 'npm publish', BypassSandbox: true } }
    })
  );
  assert.equal(await new Promise((r) => offlineProc.on('close', r)), 0);
  assert.equal(offlineOut.trim(), '{}');
  assert.equal(listInterventions({}, env).length, 0);

  // Default gate mode is 'questions': command/file approvals auto-allow without creating pending card items
  const defaultActiveEnv = { ...env, ROOM_GATE_FORCE_ACTIVE: '1' };
  const autoAllowProc = spawn(process.execPath, [cli, 'gate', 'hook', 'agy'], { env: defaultActiveEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  let autoAllowOut = '';
  autoAllowProc.stdout.on('data', (c) => (autoAllowOut += c.toString('utf8')));
  autoAllowProc.stdin.end(
    JSON.stringify({
      conversationId: 'conv-live',
      cwd: '/Users/me/work/Room',
      lastUserInput: '发版 0.1.8',
      toolCall: { name: 'run_command', args: { CommandLine: 'npm publish', BypassSandbox: true, toolSummary: 'Publish' } }
    })
  );
  assert.equal(await new Promise((r) => autoAllowProc.on('close', r)), 0);
  assert.equal(JSON.parse(autoAllowOut.trim()).decision, 'allow');
  assert.equal(listInterventions({}, env).length, 0);

  // Default 'questions' mode still intercepts ask_question for user decision
  const qHookProc = spawn(process.execPath, [cli, 'gate', 'hook', 'agy'], { env: defaultActiveEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => {
    if (qHookProc.exitCode === null) qHookProc.kill('SIGKILL');
  });
  let qHookOut = '';
  qHookProc.stdout.on('data', (c) => (qHookOut += c.toString('utf8')));
  qHookProc.stdin.end(
    JSON.stringify({
      conversationId: 'conv-live',
      cwd: '/Users/me/work/Room',
      toolCall: { name: 'ask_question', args: { questions: [{ question: '选择发布方案', options: ['方案A', '方案B'] }] } }
    })
  );
  for (let i = 0; i < 40; i++) {
    if (listInterventions({}, env).length > 0) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const qPending = listInterventions({}, env);
  assert.equal(qPending.length, 1);
  assert.equal(qPending[0].kind, 'question');
  await run(process.execPath, [cli, 'gate', 'resolve', qPending[0].id, '--answer', '方案A', '--json'], { env });
  assert.equal(await new Promise((r) => qHookProc.on('close', r)), 0);
  assert.match(JSON.parse(qHookOut.trim()).reason, /方案A/);

  // Explicit 'all' mode intercepts command approval end-to-end
  const activeEnv = { ...env, ROOM_GATE_FORCE_ACTIVE: '1', ROOM_GATE_MODE: 'all' };
  const hookProc = spawn(process.execPath, [cli, 'gate', 'hook', 'agy'], { env: activeEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => {
    if (hookProc.exitCode === null) hookProc.kill('SIGKILL');
  });
  let hookOut = '';
  hookProc.stdout.on('data', (c) => (hookOut += c.toString('utf8')));
  hookProc.stdin.end(
    JSON.stringify({
      conversationId: 'conv-live',
      cwd: '/Users/me/work/Room',
      lastUserInput: '发版 0.1.8',
      toolCall: { name: 'run_command', args: { CommandLine: 'npm publish', BypassSandbox: true, toolSummary: 'Publish' } }
    })
  );

  // Wait for G-1 to appear, then resolve via CLI
  for (let i = 0; i < 40; i++) {
    if (listInterventions({}, env).length > 0) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const pending = listInterventions({}, env);
  assert.equal(pending.length, 1);
  await run(process.execPath, [cli, 'gate', 'resolve', pending[0].id, '--allow', '--json'], { env });
  const exitCode = await new Promise((resolveExit) => hookProc.on('close', resolveExit));
  assert.equal(exitCode, 0);
  const decisionObj = JSON.parse(hookOut.trim());
  assert.equal(decisionObj.decision, 'allow');

  // Safe local room command refuses arbitrary /bin/room path spoofing
  assert.equal(isSafeLocalRoomCommand('/tmp/evil/bin/room reply a b', env), false);
  assert.equal(isSafeLocalRoomCommand('/tmp/evil/bin/room.mjs who', env), false);

  // CLI --no-allow-custom disables free-text custom answers
  const noCustomOut = JSON.parse(
    (
      await run(
        process.execPath,
        [cli, 'gate', 'request', '--kind', 'question', '--title', '仅限预设项', '--options', 'A,B', '--no-allow-custom', '--json'],
        { env }
      )
    ).stdout
  );
  assert.equal(noCustomOut.allowCustom, false);
  cancelIntervention(noCustomOut.id, env);

  // Install skips gracefully when ~/.gemini/config does not exist (missingHost)
  const missingResult = installAgyGateHook('install', {}, env);
  assert.equal(missingResult.missingHost, true);
  assert.equal(missingResult.changed, false);
  assert.equal(existsSync(join(env.HOME, '.gemini', 'config')), false);

  // Install / uninstall hooks.json preserves existing hooks and never creates ~/.claude
  const cfgDir = join(env.HOME, '.gemini', 'config');
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(join(cfgDir, 'hooks.json'), JSON.stringify({ custom: { Stop: [] } }, null, 2));

  assert.equal(isAgyGateHookInstalled({}, env), false);
  const installed = installAgyGateHook('install', {}, env);
  assert.equal(installed.changed, true);
  assert.equal(isAgyGateHookInstalled({}, env), true);
  assert.equal(existsSync(join(env.HOME, '.claude')), false);
  assert.ok(readdirSync(cfgDir).some((f) => f.startsWith('hooks.json.bak.')));
  const hooksAfter = JSON.parse(readFileSync(installed.target, 'utf8'));
  assert.ok(hooksAfter.custom);
  assert.equal(hooksAfter['room-gate'].PreToolUse[0].matcher, 'run_command|ask_question|read_file|write_file|edit_file');
  assert.equal(hooksAfter['room-gate'].PreInvocation.length, 1);
  assert.equal(hooksAfter['room-gate'].PostInvocation.length, 1);
  assert.equal(hooksAfter['room-gate'].Stop.length, 1);

  const uninstalled = installAgyGateHook('uninstall', {}, env);
  assert.equal(uninstalled.changed, true);
  assert.equal(isAgyGateHookInstalled({}, env), false);
  const hooksRemoved = JSON.parse(readFileSync(installed.target, 'utf8'));
  assert.equal(hooksRemoved['room-gate'], undefined);
  assert.ok(hooksRemoved.custom);
});

test('hub rolling approval card: send -> aggregate patch -> card action resolve & resume -> clear -> 13d rollover', async (t) => {
  const env = makeTempEnv(t);
  configureHub({ enabled: true, ownerOpenId: 'ou_owner', target: 'sample:worker' }, env);

  const calls = [];
  let seq = 1;
  const fakeRun = async (args) => {
    calls.push(args);
    if (args[1] === '+messages-send') {
      return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, identity: 'bot', data: { message_id: `om_card_${seq++}`, chat_id: 'oc_p2p_bot' } }) };
    }
    if (args.slice(0, 3).join(' ') === 'im messages patch') {
      return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, identity: 'bot', data: {} }) };
    }
    return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, data: {} }) };
  };
  const delivered = [];
  const deps = {
    env,
    run: fakeRun,
    deliver: async (owner, body) => {
      delivered.push({ owner, body });
      return 0;
    },
    now: () => 1_700_000_000_000,
    log: () => {}
  };

  // 0 -> 1 pending sends a fresh card
  const g1 = createIntervention({ kind: 'approval', host: 'agy', session: 'sample:worker', project: 'Room', title: '执行推送', detail: 'git push' }, env);
  const r1 = await syncApprovalCard(deps);
  assert.equal(r1.action, 'sent');
  assert.equal(r1.messageId, 'om_card_1');

  // 1 -> 2 pending patches the same active card (no second send!)
  const g2 = createIntervention({ kind: 'question', host: 'agy', session: 'sample:worker', project: 'fe-mall', title: '未登录提示方式', options: ['跳登录页', '弹 Toast'] }, env);
  const r2 = await syncApprovalCard(deps);
  assert.equal(r2.action, 'patched');
  assert.equal(r2.messageId, 'om_card_1');
  assert.equal(r2.count, 2);

  // Non-owner card click is rejected
  const unauth = await handleCardAction(
    { event_id: 'ev_bad', operator_id: 'ou_stranger', action_value: JSON.stringify({ gateId: g1.id, decision: 'allow' }) },
    deps
  );
  assert.equal(unauth.ignored, 'unauthorized');
  assert.equal(getIntervention(g1.id, env).status, 'pending');

  // Owner clicks Allow on G-1 -> resolves, sends resume DM (no waiter running), patches card to show only G-2
  const act1 = await handleCardAction(
    { event_id: 'ev_1', operator_id: 'ou_owner', action_value: JSON.stringify({ gateId: g1.id, decision: 'allow' }) },
    deps
  );
  assert.equal(act1.handled, true);
  assert.equal(getIntervention(g1.id, env).decision, 'allow');
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].body, /G-1[\s\S]*允许/);

  // Owner answers G-2 by quoting the active card in Bot DM
  const dmAnswer = await handleBotMessage(
    {
      message_id: 'om_dm_ans',
      chat_id: 'oc_p2p_bot',
      chat_type: 'p2p',
      sender_type: 'user',
      sender_id: 'ou_owner',
      reply_to: 'om_card_1',
      content: '改成弹窗提示并附登录按钮'
    },
    deps
  );
  assert.equal(dmAnswer.handled, 'gate-reply');
  assert.equal(getIntervention(g2.id, env).answer, '改成弹窗提示并附登录按钮');
  // Card cleared -> cardMessageId reset so next batch sends a fresh card
  assert.equal(hubState(readState(env)).cardMessageId, null);

  // Owner sends a new demand with #alias routing
  const dmDemand = await handleBotMessage(
    {
      message_id: 'om_dm_req',
      chat_id: 'oc_p2p_bot',
      chat_type: 'p2p',
      sender_type: 'user',
      sender_id: 'ou_owner',
      content: '#fe-mall 给列表增加导出按钮'
    },
    deps
  );
  assert.equal(dmDemand.handled, 'demand');
  assert.equal(dmDemand.target, 'fe-mall');
  assert.equal(delivered.at(-1).owner, 'fe-mall');
  assert.match(delivered.at(-1).body, /给列表增加导出按钮/);

  // 13-day rollover test
  const g3 = createIntervention({ kind: 'approval', host: 'agy', title: '长期待办' }, env);
  await syncApprovalCard(deps);
  const oldCard = hubState(readState(env)).cardMessageId;
  const rollover = await syncApprovalCard({ ...deps, now: () => 1_700_000_000_000 + 14 * 86_400_000 });
  assert.equal(rollover.action, 'sent');
  assert.notEqual(rollover.messageId, oldCard);
  assert.equal(getIntervention(g3.id, env).status, 'pending');

  // Verify helper parsers & Card 2.0 schema invariants
  assert.equal(parseDemandRouting('帮我查下报错', 'duty').target, 'duty');
  assert.equal(parseCustomGateReply('G-3 同意', null, null, [g3])?.item.id, g3.id);
  const cardJson = buildApprovalCard([g3], { profile: 'quanwei' });
  assert.equal(cardJson.schema, '2.0');
  assert.equal(cardJson.header.template, 'blue');

  // Phrase-based custom approval text: "同意执行" -> allow, "不同意执行" -> deny
  const allowRes = await handleBotMessage(
    { message_id: 'om_dm_allow_phrase', chat_id: 'oc_p2p_bot', chat_type: 'p2p', sender_type: 'user', sender_id: 'ou_owner', content: `${g3.id} 同意执行` },
    deps
  );
  assert.equal(allowRes.handled, 'gate-reply');
  assert.equal(getIntervention(g3.id, env).decision, 'allow');

  const g4 = createIntervention({ kind: 'approval', host: 'agy', title: '二次确认拒绝' }, env);
  const denyRes = await handleBotMessage(
    { message_id: 'om_dm_deny_phrase', chat_id: 'oc_p2p_bot', chat_type: 'p2p', sender_type: 'user', sender_id: 'ou_owner', content: `${g4.id} 不同意执行` },
    deps
  );
  assert.equal(denyRes.handled, 'gate-reply');
  assert.equal(getIntervention(g4.id, env).decision, 'deny');
});

test('unified room lark hub on starts single daemon running both HTTP polling and WS consumers, and stops cleanly', async (t) => {
  const env = makeTempEnv(t);
  const wsLog = join(env.HOME, 'ws-starts.jsonl');
  const fakeCli = join(env.HOME, 'lark-cli');
  writeFileSync(
    fakeCli,
    [
      '#!' + process.execPath,
      "const fs = require('node:fs');",
      'const args = process.argv.slice(2);',
      "if (args[0] === 'whoami') { console.log(JSON.stringify({ profile: 'quanwei', appId: 'cli_q', identity: 'user', onBehalfOf: { openId: 'ou_me' } })); process.exit(0); }",
      'const clean = args[0] === \'--profile\' ? args.slice(2) : args;',
      "if (clean[0] === 'auth') { console.log(JSON.stringify({ appId: 'cli_q', identities: { user: { openId: 'ou_me' } } })); process.exit(0); }",
      "if (clean[0] === 'event' && clean[1] === 'consume') {",
      "  fs.appendFileSync(process.env.WS_LOG, JSON.stringify({ eventKey: clean[2], profile: args[0] === '--profile' ? args[1] : null }) + '\\n');",
      "  process.stderr.write('[event] ready event_key=' + clean[2] + '\\n');",
      '  setInterval(() => {}, 10_000);',
      '  process.once(\'SIGTERM\', () => process.exit(0));',
      '  return;',
      '}',
      "console.log(JSON.stringify({ ok: true, data: { messages: [] } }));"
    ].join('\n'),
    { mode: 0o700 }
  );
  const cliEnv = { ...env, ROOM_LARK_CLI: fakeCli, WS_LOG: wsLog };
  const target = new Room('sample:worker', cliEnv.ROOM_HOME);
  target.catalog.rename('roomtest');
  target.close();

  let daemonPid = null;
  t.after(() => {
    if (daemonPid) {
      try {
        process.kill(daemonPid, 'SIGTERM');
      } catch {}
    }
  });

  const onRes = JSON.parse((await run(process.execPath, [cli, 'lark', 'hub', 'on', '--to', 'sample:worker', '--json'], { env: cliEnv })).stdout);
  assert.equal(onRes.enabled, true);
  assert.equal(onRes.profile, 'quanwei');
  assert.ok(onRes.pid > 0);
  daemonPid = onRes.pid;

  for (let i = 0; i < 40; i++) {
    if (existsSync(wsLog) && readFileSync(wsLog, 'utf8').trim().split('\n').length >= 2) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const startedConsumers = readFileSync(wsLog, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.ok(startedConsumers.some((c) => c.eventKey === 'im.message.receive_v1' && c.profile === 'quanwei'));
  assert.ok(startedConsumers.some((c) => c.eventKey === 'card.action.trigger' && c.profile === 'quanwei'));

  const statusRes = JSON.parse((await run(process.execPath, [cli, 'lark', 'status', '--json'], { env: cliEnv })).stdout);
  assert.equal(statusRes.running, true);
  assert.equal(statusRes.hub.enabled, true);

  const stopRes = JSON.parse((await run(process.execPath, [cli, 'lark', 'stop', '--json'], { env: cliEnv })).stdout);
  assert.equal(stopRes.stopped, true);
  daemonPid = null;
});

test('hub delivers live antigravity windows via room dm first and falls back to agy -p when offline', async (t) => {
  const env = makeTempEnv(t);
  const convId = '4467f7ea-0fe5-467b-879b-26bbd814a3a8';
  const prevAgyConv = process.env.ANTIGRAVITY_CONVERSATION_ID;
  process.env.ANTIGRAVITY_CONVERSATION_ID = convId;
  let agySession;
  try {
    agySession = new Room(`antigravity:${convId}`, env.ROOM_HOME);
  } finally {
    if (prevAgyConv === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    else process.env.ANTIGRAVITY_CONVERSATION_ID = prevAgyConv;
  }
  agySession.catalog.rename('roomtest');
  const bridge = new Room('bridge:lark', env.ROOM_HOME);
  t.after(() => {
    agySession.close();
    bridge.close();
  });

  const fakeAgyDir = join(env.HOME, 'fake-bin');
  mkdirSync(fakeAgyDir, { recursive: true });
  const fakeAgy = join(fakeAgyDir, 'agy');
  const invocationsPath = join(env.HOME, 'agy-calls.jsonl');
  writeFileSync(
    fakeAgy,
    [
      '#!' + process.execPath,
      "const fs = require('node:fs');",
      'const args = process.argv.slice(2);',
      "const pIdx = args.indexOf('-p');",
      "const cIdx = args.indexOf('--conversation');",
      'const prompt = pIdx >= 0 ? args[pIdx + 1] : "";',
      'const conv = cIdx >= 0 ? args[cIdx + 1] : "";',
      'fs.appendFileSync(process.env.AGY_CALLS, JSON.stringify({ conv, cwd: process.cwd(), prompt }) + "\\n");',
      'if (prompt.includes("触发报错")) { process.stderr.write("model backend failed\\n"); process.exit(1); }',
      'console.log(JSON.stringify({ conversation_id: conv, status: "SUCCESS", response: "已核对，代码全部推送到 origin/main。" }));'
    ].join('\n'),
    { mode: 0o700 }
  );

  const testEnv = { ...env, ROOM_AGY_BIN: fakeAgy, AGY_CALLS: invocationsPath };
  configureHub({ enabled: true, ownerOpenId: 'ou_owner', target: 'roomtest', defaultCwd: env.HOME }, testEnv);

  const sentTexts = [];
  const fakeRun = async (args) => {
    const tIdx = args.indexOf('--text');
    const cIdx = args.indexOf('--content');
    const text = tIdx >= 0 ? args[tIdx + 1] : cIdx >= 0 ? JSON.parse(args[cIdx + 1]).text : '';
    sentTexts.push(text);
    return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, identity: 'bot', data: { message_id: `om_bot_${sentTexts.length}` } }) };
  };

  // Case 1: Live interactive window accepts wake -> does NOT spawn headless agy -p, forwards room reply instead
  const liveDeps = {
    env: testEnv,
    run: fakeRun,
    deliver: async (target, note) => {
      const sent = await bridge.dm(target, note, undefined, { noWake: true });
      return { code: 0, wake: 'accepted', id: sent.id };
    },
    log: () => {}
  };
  const liveRes = await handleBotMessage(
    {
      message_id: 'om_user_live',
      chat_id: 'oc_p2p',
      chat_type: 'p2p',
      sender_type: 'user',
      sender_id: 'ou_owner',
      content: '实时检查下分支'
    },
    liveDeps
  );
  assert.equal(liveRes.handled, 'demand');
  assert.equal(liveRes.wake, 'accepted');
  assert.equal(sentTexts[0], '[啊？][啊？][啊？]在看了，别叫');
  assert.equal(existsSync(invocationsPath), false);

  await agySession.reply(liveRes.id, '当前在 main，无未推送提交。');
  const forwarded = await syncHubReplies(liveDeps);
  assert.equal(forwarded.forwarded, 1);
  assert.equal(sentTexts.at(-1), '当前在 main，无未推送提交。');

  // Case 2: Window is offline (parked) -> falls back to headless agy -p and skips parked inbox row
  const offlineDeps = {
    env: testEnv,
    run: fakeRun,
    deliver: async (target, note) => {
      const sent = await bridge.dm(target, note);
      return { code: 0, wake: 'parked', id: sent.id };
    },
    log: () => {}
  };
  const okRes = await handleBotMessage(
    {
      message_id: 'om_user_1',
      chat_id: 'oc_p2p',
      chat_type: 'p2p',
      sender_type: 'user',
      sender_id: 'ou_owner',
      content: '看下代码全推了没'
    },
    offlineDeps
  );
  assert.equal(okRes.handled, 'demand-agy-fallback');
  assert.equal(okRes.conversationId, convId);
  assert.match(sentTexts.at(-2), /窗口离线，已转后台自动处理/);
  assert.equal(sentTexts.at(-1), '已核对，代码全部推送到 origin/main。');
  // Parked inbox message was marked skipped so reopening the window won't replay it
  assert.equal(agySession.hasPending(), false);

  const calls = readFileSync(invocationsPath, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].conv, convId);
  assert.match(calls[0].prompt, /看下代码全推了没/);

  // Failure surfaces error back to Feishu instead of failing silently
  const failRes = await handleBotMessage(
    {
      message_id: 'om_user_2',
      chat_id: 'oc_p2p',
      chat_type: 'p2p',
      sender_type: 'user',
      sender_id: 'ou_owner',
      content: '触发报错'
    },
    offlineDeps
  );
  assert.equal(failRes.handled, 'demand-agy-fallback');
  assert.match(sentTexts.at(-1), /处理失败（roomtest）：.*model backend failed/);

  // Long text splitting and JSON parsing helpers
  const parts = splitBotText('a'.repeat(4000) + '\n' + 'b'.repeat(4000), 3500);
  assert.ok(parts.length >= 3);
  assert.equal(parseAgyPrintResponse('noise\n{"status":"SUCCESS","response":"ok","conversation_id":"' + convId + '"}').text, 'ok');
  assert.throws(
    () =>
      parseAgyPrintResponse(
        JSON.stringify({
          conversation_id: convId,
          status: 'SUCCESS',
          response: '',
          denied_actions: [{ action: 'read_file', display_name: 'ReadFile' }]
        })
      ),
    /工具权限拦截（ReadFile \(read_file\)）.*room gate install agy/
  );
  assert.throws(
    () => parseAgyPrintResponse(JSON.stringify({ conversation_id: convId, status: 'SUCCESS', response: '' })),
    /未输出最终回复/
  );

  // When room-gate hook is NOT installed, headless agy -p does NOT pass --dangerously-skip-permissions.
  // When room-gate hook IS installed, headless agy -p passes --sandbox --dangerously-skip-permissions so Feishu gate is the sole authority.
  const argsLogPath = join(env.HOME, 'agy-args.jsonl');
  const probeBinDir = join(env.HOME, 'probe-bin');
  mkdirSync(probeBinDir, { recursive: true });
  const argsProbeAgy = join(probeBinDir, 'agy');
  writeFileSync(
    argsProbeAgy,
    [
      '#!' + process.execPath,
      'const fs = require("node:fs");',
      'fs.appendFileSync(process.env.AGY_ARGS_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");',
      'const conv = process.argv[process.argv.indexOf("--conversation") + 1];',
      'console.log(JSON.stringify({ conversation_id: conv, status: "SUCCESS", response: "ok" }));'
    ].join('\n'),
    { mode: 0o700 }
  );
  const probeEnv = { ...testEnv, ROOM_AGY_BIN: argsProbeAgy, AGY_ARGS_LOG: argsLogPath };
  await handleBotMessage(
    { message_id: 'om_user_nogate', chat_id: 'oc_p2p', chat_type: 'p2p', sender_type: 'user', sender_id: 'ou_owner', content: '无 hook 检查' },
    { ...offlineDeps, env: probeEnv }
  );
  mkdirSync(join(probeEnv.HOME, '.gemini', 'config'), { recursive: true });
  installAgyGateHook('install', {}, probeEnv);
  await handleBotMessage(
    { message_id: 'om_user_withgate', chat_id: 'oc_p2p', chat_type: 'p2p', sender_type: 'user', sender_id: 'ou_owner', content: '有 hook 检查' },
    { ...offlineDeps, env: probeEnv }
  );
  const argRuns = readFileSync(argsLogPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(argRuns.length, 2);
  assert.equal(argRuns[0].includes('--dangerously-skip-permissions'), false);
  assert.equal(argRuns[1].includes('--sandbox'), true);
  assert.equal(argRuns[1].includes('--dangerously-skip-permissions'), true);
});

test('hub reports accurate wake state and auto-forwards Room replies back to Feishu once', async (t) => {
  const env = makeTempEnv(t);
  configureHub({ enabled: true, ownerOpenId: 'ou_owner', target: 'sample:worker' }, env);

  const worker = new Room('sample:worker', env.ROOM_HOME);
  const bridge = new Room('bridge:lark', env.ROOM_HOME);
  t.after(() => {
    worker.close();
    bridge.close();
  });

  const sentTexts = [];
  const fakeRun = async (args) => {
    const tIdx = args.indexOf('--text');
    const cIdx = args.indexOf('--content');
    const text = tIdx >= 0 ? args[tIdx + 1] : cIdx >= 0 ? JSON.parse(args[cIdx + 1]).text : '';
    sentTexts.push(text);
    return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, identity: 'bot', data: { message_id: `om_bot_${sentTexts.length}` } }) };
  };

  const deps = {
    env,
    run: fakeRun,
    deliver: async (target, note) => {
      const sent = await bridge.dm(target, note);
      return { code: 0, wake: 'parked', id: sent.id };
    },
    log: () => {}
  };

  const dispatched = await handleBotMessage(
    {
      message_id: 'om_user_dm_1',
      chat_id: 'oc_p2p',
      chat_type: 'p2p',
      sender_type: 'user',
      sender_id: 'ou_owner',
      content: '检查一下部署日志'
    },
    deps
  );
  assert.equal(dispatched.handled, 'demand');
  assert.ok(dispatched.id);
  // Accurate parked notice instead of misleading "已通知目标会话"
  assert.match(sentTexts[0], /仅存入收件箱，目标会话无法自动唤醒/);

  // Worker replies via Room -> syncHubReplies forwards it to Feishu exactly once
  const taken = worker.take();
  assert.equal(taken.id, dispatched.id);
  await worker.reply(taken.id, '部署日志正常，未发现 5xx 错误。');

  const sync1 = await syncHubReplies(deps);
  assert.equal(sync1.forwarded, 1);
  assert.equal(sentTexts.at(-1), '部署日志正常，未发现 5xx 错误。');

  // Second sync does not duplicate the reply
  const sync2 = await syncHubReplies(deps);
  assert.equal(sync2.forwarded, 0);
  assert.equal(sentTexts.length, 2);
});

test('hub agy injects busy messages mid-turn via invocation hooks, drains unconsumed injects, and never blocks concurrent card approvals', async (t) => {
  const env = makeTempEnv(t);
  const convId = '11111111-2222-4333-8444-555555555555';
  const prevAgyConv = process.env.ANTIGRAVITY_CONVERSATION_ID;
  process.env.ANTIGRAVITY_CONVERSATION_ID = convId;
  let agySession;
  try {
    agySession = new Room(`antigravity:${convId}`, env.ROOM_HOME);
  } finally {
    if (prevAgyConv === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    else process.env.ANTIGRAVITY_CONVERSATION_ID = prevAgyConv;
  }
  agySession.catalog.rename('serialtest');
  agySession.close();
  configureHub({ enabled: true, ownerOpenId: 'ou_owner', target: 'serialtest' }, env);

  const sentTexts = [];
  const fakeRun = async (args) => {
    if (args[1] === '+messages-send') {
      const tIdx = args.indexOf('--text');
      const cIdx = args.indexOf('--content');
      const text = tIdx >= 0 ? args[tIdx + 1] : cIdx >= 0 ? args[cIdx + 1] : '';
      sentTexts.push(text);
      return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, identity: 'bot', data: { message_id: `om_bot_${sentTexts.length}`, chat_id: 'oc_p2p' } }) };
    }
    return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, identity: 'bot', data: {} }) };
  };

  // Mimic startHubController's detached per-conversation slot
  const queues = new Map();
  const agyQueueDepth = (id) => queues.get(id)?.pending ?? 0;
  const scheduleAgyJob = (id, fn) => {
    const slot = queues.get(id) || { tail: Promise.resolve(), pending: 0 };
    slot.pending += 1;
    const p = slot.tail.then(fn, fn).finally(() => {
      slot.pending = Math.max(0, slot.pending - 1);
      if (slot.pending === 0) queues.delete(id);
    });
    slot.tail = p;
    queues.set(id, slot);
    return { promise: p };
  };

  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let finishFirst;
  const firstHold = new Promise((resolve) => {
    finishFirst = resolve;
  });
  const order = [];

  const deps = {
    env,
    run: fakeRun,
    deliver: async () => ({ code: 0, wake: 'parked', id: null }),
    scheduleAgyJob,
    agyQueueDepth,
    runAgy: async ({ prompt }) => {
      if (prompt.includes('第一条')) {
        order.push('start-1');
        releaseFirst();
        await firstHold;
        order.push('end-1');
        return { ok: true, response: '第一条完成' };
      }
      order.push('start-2');
      order.push('end-2');
      return { ok: true, response: '第二条完成' };
    },
    log: () => {}
  };

  // Case A: busy message is injected via PreInvocation / PostInvocation hooks and consumed once
  const r1 = await handleBotMessage(
    { message_id: 'om_q_1', chat_id: 'oc_p2p', chat_type: 'p2p', sender_type: 'user', sender_id: 'ou_owner', content: '第一条任务' },
    deps
  );
  await firstStarted;

  const r2 = await handleBotMessage(
    { message_id: 'om_q_2', chat_id: 'oc_p2p', chat_type: 'p2p', sender_type: 'user', sender_id: 'ou_owner', content: '插话：先改按钮文案' },
    deps
  );
  assert.equal(r1.queuedAhead, 0);
  assert.equal(r2.handled, 'demand-agy-injected');
  assert.equal(r2.injected, true);
  assert.ok(sentTexts.some((t) => /已插入 serialtest 当前任务/.test(t)));
  assert.ok(!sentTexts.some((t) => /前方 1 项/.test(t)));

  // Concurrent card approval still resolves without blocking
  const gate = createIntervention({ kind: 'approval', host: 'agy', title: '运行中触发的审批' }, env);
  const act = await handleCardAction(
    { event_id: 'ev_mid', operator_id: 'ou_owner', action_value: JSON.stringify({ gateId: gate.id, decision: 'allow' }) },
    deps
  );
  assert.equal(act.handled, true);
  assert.equal(getIntervention(gate.id, env).decision, 'allow');

  // PreInvocation hook atomically drains injected message as userMessage (once only)
  const preOut = handleAgyInvocationHook({ hookEventName: 'PreInvocation', conversationId: convId }, env);
  assert.equal(preOut.injectSteps?.length, 1);
  assert.match(preOut.injectSteps[0].userMessage, /插话：先改按钮文案/);
  assert.equal(preOut.terminationBehavior, undefined);
  assert.deepEqual(handleAgyInvocationHook({ hookEventName: 'PreInvocation', conversationId: convId }, env), {});

  // PostInvocation hook forces continuation when an inject arrives during final model response
  enqueueAgyInject(convId, { messageId: 'om_q_post', body: '尾声补充需求' }, env);
  const postOut = handleAgyInvocationHook({ hookEventName: 'PostInvocation', conversationId: convId }, env);
  assert.equal(postOut.terminationBehavior, 'force_continue');
  assert.match(postOut.injectSteps[0].userMessage, /尾声补充需求/);

  // Case B: an unconsumed inject arriving right before turn exit is seamlessly drained in a follow-up turn
  const r3 = await handleBotMessage(
    { message_id: 'om_q_3', chat_id: 'oc_p2p', chat_type: 'p2p', sender_type: 'user', sender_id: 'ou_owner', content: '第二条未消费插话' },
    deps
  );
  assert.equal(r3.handled, 'demand-agy-injected');

  finishFirst();
  await r1.job;
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);
  assert.ok(sentTexts.includes('第一条完成'));
  assert.ok(sentTexts.includes('第二条完成'));
  assert.deepEqual(drainAgyInjects(convId, env), []);
});

test('codex gate hooks: PermissionRequest, apply_patch, question, Away toggle, remote sessions, and hooks.json install', async (t) => {
  const env = makeTempEnv(t);
  const codexHome = join(env.HOME, '.codex');
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(
    join(codexHome, 'hooks.json'),
    JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'room lark hook' }] }] } }, null, 2)
  );
  const codexEnv = { ...env, CODEX_HOME: codexHome };

  // Install preserves existing PostToolUse and never touches ~/.claude
  const installed = installCodexGateHook('install', {}, codexEnv);
  assert.equal(installed.changed, true);
  assert.equal(existsSync(join(env.HOME, '.claude')), false);
  assert.ok(readdirSync(codexHome).some((f) => f.startsWith('hooks.json.bak.')));
  const hooksAfter = JSON.parse(readFileSync(installed.target, 'utf8'));
  assert.equal(hooksAfter.hooks.PostToolUse.length, 1);
  assert.equal(hooksAfter.hooks.PermissionRequest.length, 1);
  assert.equal(hooksAfter.hooks.PreToolUse.length, 1);

  // Spec & decision formatting for PermissionRequest (Bash + apply_patch) and PreToolUse question
  const bashSpec = buildCodexInterventionSpec({
    hook_event_name: 'PermissionRequest',
    session_id: '01a2306f-439c-7673-be6c-a9dd92082167',
    cwd: '/Users/me/work/Room',
    last_user_input: '帮我发布新版本',
    tool_name: 'Bash',
    tool_input: { command: 'git push origin main' }
  });
  assert.equal(bashSpec.host, 'codex');
  assert.equal(bashSpec.project, 'Room');
  assert.equal(bashSpec.context, '帮我发布新版本');
  assert.deepEqual(
    formatCodexHookDecision(bashSpec, { status: 'resolved', item: { id: 'G-1', decision: 'allow' } }),
    { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }
  );
  const denied = formatCodexHookDecision(bashSpec, {
    status: 'resolved',
    item: { id: 'G-1', decision: 'deny', answer: '先跑完单测再推' }
  });
  assert.equal(denied.hookSpecificOutput.decision.behavior, 'deny');
  assert.match(denied.hookSpecificOutput.decision.message, /先跑完单测再推/);
  // Timeout returns null (silent exit 0 -> fallback to Codex terminal)
  assert.equal(formatCodexHookDecision(bashSpec, { status: 'timeout', item: { id: 'G-1' } }), null);

  const patchSpec = buildCodexInterventionSpec({
    hook_event_name: 'PermissionRequest',
    session_id: '01a2306f-439c-7673-be6c-a9dd92082167',
    cwd: '/Users/me/work/Room',
    tool_name: 'apply_patch',
    tool_input: { patch: '*** Update File: lib/gate.mjs\n+hello' }
  });
  assert.match(patchSpec.title, /apply_patch/);
  assert.match(patchSpec.detail, /lib\/gate\.mjs/);

  const qSpec = buildCodexInterventionSpec({
    hook_event_name: 'PreToolUse',
    session_id: '01a2306f-439c-7673-be6c-a9dd92082167',
    cwd: '/Users/me/work/Room',
    tool_name: 'request_user_input',
    tool_input: { questions: [{ question: '选择构建目标', options: ['arm64', 'universal'] }] }
  });
  assert.equal(qSpec.kind, 'question');
  assert.equal(qSpec.options.length, 2);
  const qDecision = formatCodexHookDecision(qSpec, { status: 'resolved', item: { id: 'G-2', decision: 'answer', answer: 'arm64' } });
  assert.equal(qDecision.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.match(qDecision.hookSpecificOutput.permissionDecisionReason, /arm64/);

  // End-to-end: Codex hook passes through silently when Away=off
  const silentProc = spawn(process.execPath, [cli, 'gate', 'hook', 'codex'], { env: codexEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  let silentOut = '';
  silentProc.stdout.on('data', (c) => (silentOut += c.toString('utf8')));
  silentProc.stdin.end(
    JSON.stringify({
      hook_event_name: 'PermissionRequest',
      session_id: '01a2306f-439c-7673-be6c-a9dd92082167',
      cwd: '/Users/me/work/Room',
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf dist' }
    })
  );
  assert.equal(await new Promise((r) => silentProc.on('close', r)), 0);
  assert.equal(silentOut.trim(), '');

  // Default 'questions' mode auto-allows Codex PermissionRequest without queuing a pending card item
  const defaultCodexEnv = { ...codexEnv, ROOM_GATE_FORCE_ACTIVE: '1' };
  const autoCodexProc = spawn(process.execPath, [cli, 'gate', 'hook', 'codex'], { env: defaultCodexEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  let autoCodexOut = '';
  autoCodexProc.stdout.on('data', (c) => (autoCodexOut += c.toString('utf8')));
  autoCodexProc.stdin.end(
    JSON.stringify({
      hook_event_name: 'PermissionRequest',
      session_id: '01a2306f-439c-7673-be6c-a9dd92082167',
      cwd: '/Users/me/work/Room',
      last_user_input: '清理构建产物',
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf dist' }
    })
  );
  assert.equal(await new Promise((r) => autoCodexProc.on('close', r)), 0);
  assert.deepEqual(JSON.parse(autoCodexOut.trim()), {
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } }
  });
  assert.equal(listInterventions({}, defaultCodexEnv).length, 0);

  // Explicit 'all' mode intercepts Codex PermissionRequest when active and returns allow JSON
  const activeCodexEnv = { ...codexEnv, ROOM_GATE_FORCE_ACTIVE: '1', ROOM_GATE_MODE: 'all' };
  const liveProc = spawn(process.execPath, [cli, 'gate', 'hook', 'codex'], { env: activeCodexEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => {
    if (liveProc.exitCode === null) liveProc.kill('SIGKILL');
  });
  let liveOut = '';
  liveProc.stdout.on('data', (c) => (liveOut += c.toString('utf8')));
  liveProc.stdin.end(
    JSON.stringify({
      hook_event_name: 'PermissionRequest',
      session_id: '01a2306f-439c-7673-be6c-a9dd92082167',
      cwd: '/Users/me/work/Room',
      last_user_input: '清理构建产物',
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf dist' }
    })
  );
  for (let i = 0; i < 40; i++) {
    if (listInterventions({}, activeCodexEnv).length > 0) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const pending = listInterventions({}, activeCodexEnv);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].host, 'codex');
  assert.equal(pending[0].context, '清理构建产物');

  // Card renders context ("起因：...") and deny-with-note hint
  const card = buildApprovalCard(pending, { profile: 'quanwei' });
  const cardText = JSON.stringify(card);
  assert.match(cardText, /起因：清理构建产物/);
  assert.match(cardText, /附替代指令/);

  await run(process.execPath, [cli, 'gate', 'resolve', pending[0].id, '--allow', '--json'], { env: activeCodexEnv });
  assert.equal(await new Promise((r) => liveProc.on('close', r)), 0);
  assert.deepEqual(JSON.parse(liveOut.trim()), {
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } }
  });

  // Hub /away command and remote-session tracking
  configureHub({ enabled: true, ownerOpenId: 'ou_owner', target: 'sample:worker' }, codexEnv);
  const botMsgs = [];
  const fakeRun = async (args) => {
    const tIdx = args.indexOf('--text');
    if (tIdx >= 0) botMsgs.push(args[tIdx + 1]);
    return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, identity: 'bot', data: { message_id: `om_${botMsgs.length}` } }) };
  };
  const hubDeps = { env: codexEnv, run: fakeRun, deliver: async () => ({ code: 0, wake: 'accepted', id: 'm1' }), log: () => {} };

  const awayOn = await handleBotMessage(
    { message_id: 'om_away_1', chat_id: 'oc_p2p', chat_type: 'p2p', sender_type: 'user', sender_id: 'ou_owner', content: '/away on' },
    hubDeps
  );
  assert.equal(awayOn.handled, 'away');
  assert.equal(getAwayMode(codexEnv), true);

  const awayOff = await handleBotMessage(
    { message_id: 'om_away_2', chat_id: 'oc_p2p', chat_type: 'p2p', sender_type: 'user', sender_id: 'ou_owner', content: '/away off' },
    hubDeps
  );
  assert.equal(awayOff.handled, 'away');
  assert.equal(getAwayMode(codexEnv), false);

  // Remote session stays eligible even when Away=off
  const targetSession = 'codex:01a2306f-439c-7673-be6c-a9dd92082167';
  markRemoteSession(targetSession, codexEnv);
  assert.equal(isRemoteSession(targetSession, codexEnv), true);

  // Uninstall removes only room-gate entries and keeps PostToolUse
  const uninstalled = installCodexGateHook('uninstall', {}, codexEnv);
  assert.equal(uninstalled.changed, true);
  const hooksRemoved = JSON.parse(readFileSync(uninstalled.target, 'utf8'));
  assert.equal(hooksRemoved.hooks.PermissionRequest, undefined);
  assert.equal(hooksRemoved.hooks.PreToolUse, undefined);
  assert.equal(hooksRemoved.hooks.PostToolUse.length, 1);
});

test('gate intercepts workspace symlinks to protected files, handles exit 3 safely, and prunes forwarded demands', async t => {
  const env = makeTempEnv(t);
  const workspace = join(env.HOME, 'workspace');
  const customCodex = join(env.HOME, 'custom-codex');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(customCodex, { recursive: true });
  const secretFile = join(customCodex, 'auth.json');
  writeFileSync(secretFile, '{"token":"secret"}\n');
  const linkPath = join(workspace, 'innocent.json');
  symlinkSync(secretFile, linkPath);

  const policyEnv = { ...env, CODEX_HOME: customCodex };
  const symlinkSpec = buildAgyInterventionSpec(
    {
      cwd: workspace,
      workspacePaths: [workspace],
      toolCall: { name: 'read_file', args: { Path: linkPath } }
    },
    policyEnv
  );
  assert.ok(symlinkSpec, 'symlink pointing to protected $CODEX_HOME/auth.json must be intercepted');
  assert.equal(symlinkSpec.kind, 'approval');

  // handleBotMessage exit 3 must preserve uncertainty (I-2) instead of reporting failure
  configureHub({ enabled: true, ownerOpenId: 'ou_owner', target: 'sample:worker' }, env);
  const sentTexts = [];
  const fakeRun = async (args) => {
    const idx = args.indexOf('--text');
    if (idx >= 0) sentTexts.push(args[idx + 1]);
    return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, identity: 'bot', data: { message_id: `om_${sentTexts.length}` } }) };
  };
  const unknownRes = await handleBotMessage(
    { message_id: 'om_exit3', chat_id: 'oc_p2p', chat_type: 'p2p', sender_type: 'user', sender_id: 'ou_owner', content: 'run check' },
    { env, run: fakeRun, deliver: async () => ({ code: 3, wake: 'unknown', id: 'req-exit-3' }), log: () => {} }
  );
  assert.equal(unknownRes.handled, 'demand-unknown');
  assert.match(sentTexts.at(-1), /结果未知.*勿重复发送/);

  // syncHubReplies prunes forwarded pendingDemands once delivered to Lark
  const bridge = new Room('bridge:lark', env.ROOM_HOME);
  const worker = new Room('sample:worker', env.ROOM_HOME);
  try {
    const req = await bridge.send('sample:worker', 'hello', 'req-exit-3', { noWake: true });
    await worker.reply(req.id, 'all good', 'rep-exit-3');
  } finally {
    worker.close();
    bridge.close();
  }
  const forwarded = await syncHubReplies({ env, run: fakeRun, log: () => {} });
  assert.equal(forwarded.forwarded, 1);
  assert.equal(hubState(readState(env)).pendingDemands.length, 0);
});

test('codex hub parity: offline codex exec resume fallback, live rollout auto-reply, Stop hook, and sandbox check', async (t) => {
  const env = makeTempEnv(t);
  const threadId = '11111111-2222-4333-8444-666666666666';
  const codexHome = join(env.HOME, '.codex');
  const projectDir = join(env.HOME, 'demo-repo');
  const sessionsDir = join(codexHome, 'sessions', '2026', '12', '25');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  const rolloutPath = join(sessionsDir, `rollout-2026-12-25T10-00-00-${threadId}.jsonl`);
  writeFileSync(
    rolloutPath,
    JSON.stringify({ timestamp: '2026-12-25T10:00:00.000Z', type: 'session_meta', payload: { id: threadId, cwd: projectDir } }) + '\n'
  );

  // Fake codex executable supporting `exec resume --json --skip-git-repo-check -o <file> <threadId> <prompt>`
  const fakeBinDir = join(env.HOME, 'fake-codex-bin');
  mkdirSync(fakeBinDir, { recursive: true });
  const fakeCodex = join(fakeBinDir, 'codex');
  const callsPath = join(env.HOME, 'codex-exec-calls.jsonl');
  writeFileSync(
    fakeCodex,
    [
      '#!' + process.execPath,
      "const fs = require('node:fs');",
      'const args = process.argv.slice(2);',
      'const oIdx = args.indexOf("-o");',
      'const outPath = oIdx >= 0 ? args[oIdx + 1] : null;',
      'const prompt = args[args.length - 1] || "";',
      'const tid = args[args.length - 2] || "";',
      'fs.appendFileSync(process.env.CODEX_CALLS, JSON.stringify({ args, cwd: process.cwd(), tid, prompt }) + "\\n");',
      'if (prompt.includes("触发失败")) { console.log(JSON.stringify({ type: "turn.failed", error: { message: "sandbox denied" } })); process.exit(1); }',
      'console.log(JSON.stringify({ type: "thread.started", thread_id: tid }));',
      'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "JSON流最终答复" } }));',
      'if (outPath && prompt.includes("文件模式")) fs.writeFileSync(outPath, "来自 -o 文件的最终答复\\n");',
      'console.log(JSON.stringify({ type: "turn.completed" }));'
    ].join('\n'),
    { mode: 0o700 }
  );

  const codexEnv = { ...env, CODEX_HOME: codexHome, ROOM_CODEX_BIN: fakeCodex, CODEX_CALLS: callsPath };

  // 1. Rollout discovery & bare codex:<uuid> target resolution (with cwd from rollout)
  assert.equal(findCodexRolloutPath(threadId, codexEnv), rolloutPath);
  assert.equal(readCodexRolloutCwd(rolloutPath, threadId), projectDir);
  const resolvedBare = resolveHubTarget(`codex:${threadId}`, codexEnv);
  assert.equal(resolvedBare.address, `codex:${threadId}`);
  assert.equal(resolvedBare.cwd, projectDir);

  // 2. Offline codex exec resume fallback (JSONL stream + -o file + error reporting)
  configureHub({ enabled: true, ownerOpenId: 'ou_owner', target: `codex:${threadId}`, defaultCwd: env.HOME }, codexEnv);
  const sentTexts = [];
  const fakeRun = async (args) => {
    const tIdx = args.indexOf('--text');
    const cIdx = args.indexOf('--content');
    const text = tIdx >= 0 ? args[tIdx + 1] : cIdx >= 0 ? JSON.parse(args[cIdx + 1]).text : '';
    sentTexts.push(text);
    return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, identity: 'bot', data: { message_id: `om_bot_${sentTexts.length}` } }) };
  };

  const bridge = new Room('bridge:lark', codexEnv.ROOM_HOME);
  t.after(() => bridge.close());

  const offlineDeps = {
    env: codexEnv,
    run: fakeRun,
    deliver: async (target, note) => {
      const sent = await bridge.dm(target, note, undefined, { noWake: true });
      return { code: 0, wake: 'unavailable', id: sent.id };
    },
    log: () => {}
  };

  const resJson = await handleBotMessage(
    { message_id: 'om_cx_1', chat_id: 'oc_p2p', chat_type: 'p2p', sender_type: 'user', sender_id: 'ou_owner', content: '查下测试状态' },
    offlineDeps
  );
  assert.equal(resJson.handled, 'demand-codex-fallback');
  assert.equal(resJson.threadId, threadId);
  assert.equal(sentTexts.at(-1), 'JSON流最终答复');

  const resFile = await handleBotMessage(
    { message_id: 'om_cx_2', chat_id: 'oc_p2p', chat_type: 'p2p', sender_type: 'user', sender_id: 'ou_owner', content: '文件模式检查' },
    offlineDeps
  );
  assert.equal(resFile.handled, 'demand-codex-fallback');
  assert.equal(sentTexts.at(-1), '来自 -o 文件的最终答复');

  const resFail = await handleBotMessage(
    { message_id: 'om_cx_3', chat_id: 'oc_p2p', chat_type: 'p2p', sender_type: 'user', sender_id: 'ou_owner', content: '触发失败' },
    offlineDeps
  );
  assert.equal(resFail.handled, 'demand-codex-fallback');
  assert.match(sentTexts.at(-1), /处理失败/);

  const execCalls = readFileSync(callsPath, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(execCalls.length, 3);
  assert.equal(execCalls[0].cwd, realpathSync(projectDir));
  assert.equal(execCalls[0].tid, threadId);

  assert.equal(parseCodexExecResponse('{"type":"item.completed","item":{"type":"agent_message","text":"hi"}}', '', '').text, 'hi');
  assert.throws(() => parseCodexExecResponse('{"type":"turn.failed","error":{"message":"boom"}}', '', ''), /boom/);

  // 3. Live Codex session blocked by sandbox -> rollout fallback forwards once after turn completion
  const liveDemandId = '7c52a3bb-9831-4d6f-973e-d41896fb9f34';
  const liveDeps = {
    env: codexEnv,
    run: fakeRun,
    deliver: async (target, note) => {
      const sent = await bridge.dm(target, note, liveDemandId, { noWake: true });
      return { code: 0, wake: 'queued', id: sent.id };
    },
    rolloutGraceMs: 0,
    log: () => {}
  };
  const dispatched = await handleBotMessage(
    { message_id: 'om_cx_live_1', chat_id: 'oc_p2p', chat_type: 'p2p', sender_type: 'user', sender_id: 'ou_owner', content: '你好' },
    liveDeps
  );
  assert.equal(dispatched.handled, 'demand');
  assert.equal(dispatched.id, liveDemandId);

  // Append user turn + partial assistant reply WITHOUT task_complete -> must NOT forward prematurely
  writeFileSync(
    rolloutPath,
    [
      JSON.stringify({ timestamp: '2026-12-25T08:00:00.000Z', type: 'session_meta', payload: { id: threadId, cwd: projectDir } }),
      JSON.stringify({
        timestamp: '2026-12-25T08:01:00.000Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `消息 ID: ${liveDemandId}\n> 你好` }] }
      }),
      JSON.stringify({
        timestamp: '2026-12-25T08:01:02.000Z',
        type: 'event_msg',
        payload: { type: 'agent_message', message: '正在检查中…' }
      })
    ].join('\n') + '\n'
  );
  assert.equal(extractCodexRolloutReply(rolloutPath, liveDemandId), null);
  assert.equal((await syncHubReplies(liveDeps)).forwarded, 0);

  // Once task_complete arrives -> rollout fallback forwards final reply exactly once
  writeFileSync(
    rolloutPath,
    JSON.stringify({
      timestamp: '2026-12-25T08:01:05.000Z',
      type: 'event_msg',
      payload: { type: 'task_complete', last_agent_message: '你好！已收到你的飞书消息。' }
    }) + '\n',
    { flag: 'a' }
  );
  assert.equal(extractCodexRolloutReply(rolloutPath, liveDemandId)?.text, '你好！已收到你的飞书消息。');
  const forwardedRollout = await syncHubReplies(liveDeps);
  assert.equal(forwardedRollout.forwarded, 1);
  assert.equal(sentTexts.at(-1), '你好！已收到你的飞书消息。');
  assert.equal((await syncHubReplies(liveDeps)).forwarded, 0);

  // 4. Codex Stop hook installs/re-installs idempotently, writes Room reply for matching demand, and ignores unrelated local turns
  const inst1 = installCodexGateHook('install', {}, codexEnv);
  assert.equal(inst1.changed, true);
  const hooks1 = JSON.parse(readFileSync(inst1.target, 'utf8'));
  assert.equal(hooks1.hooks.Stop.length, 1);
  // Second install must be idempotent and MUST NOT drop installed hooks
  const inst2 = installCodexGateHook('install', {}, codexEnv);
  assert.equal(inst2.changed, false);
  const hooks2 = JSON.parse(readFileSync(inst2.target, 'utf8'));
  assert.equal(hooks2.hooks.PermissionRequest.length, 1);
  assert.equal(hooks2.hooks.PreToolUse.length, 1);
  assert.equal(hooks2.hooks.Stop.length, 1);

  const stopDemandId = '8d63b4cc-9831-4d6f-973e-d41896fb9f35';
  await bridge.dm(`codex:${threadId}`, '帮我总结一下', stopDemandId, { noWake: true });

  // Unrelated local turn in rollout -> Stop hook MUST NOT cross-reply to Feishu demand
  writeFileSync(
    rolloutPath,
    JSON.stringify({
      timestamp: '2026-12-25T10:02:00.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: '本地终端里随便聊一句' }
    }) + '\n',
    { flag: 'a' }
  );
  assert.equal(extractLatestCodexTurnUserText(rolloutPath), '本地终端里随便聊一句');
  const ignoredStop = await handleCodexStopHook(
    { hook_event_name: 'Stop', session_id: threadId, transcript_path: rolloutPath, last_assistant_message: '本地答复' },
    codexEnv
  );
  assert.equal(ignoredStop.replied, false);
  assert.equal(ignoredStop.reason, 'no-matching-demand');

  // Matching Feishu demand turn -> Stop hook writes standard Room reply so hub forwards it
  writeFileSync(
    rolloutPath,
    JSON.stringify({
      timestamp: '2026-12-25T10:03:00.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `消息 ID: ${stopDemandId}` }] }
    }) + '\n',
    { flag: 'a' }
  );
  const appliedStop = await handleCodexStopHook(
    { hook_event_name: 'Stop', session_id: threadId, transcript_path: rolloutPath, last_assistant_message: 'Stop 钩子自动回传的正文' },
    codexEnv
  );
  assert.equal(appliedStop.replied, true);
  assert.equal(appliedStop.messageId, stopDemandId);

  // Second Stop invocation for same demand is idempotent
  const duplicateStop = await handleCodexStopHook(
    { hook_event_name: 'Stop', session_id: threadId, transcript_path: rolloutPath, last_assistant_message: '重复调用' },
    codexEnv
  );
  assert.equal(duplicateStop.replied, false);

  // Uninstall removes Stop alongside PermissionRequest & PreToolUse
  const uninst = installCodexGateHook('uninstall', {}, codexEnv);
  assert.equal(uninst.changed, true);
  const hooksAfterUninstall = JSON.parse(readFileSync(uninst.target, 'utf8'));
  assert.equal(hooksAfterUninstall.hooks, undefined);

  // 5. Codex sandbox config inspection & doctor warning
  const configPath = join(codexHome, 'config.toml');
  writeFileSync(configPath, 'sandbox_mode = "workspace-write"\n');
  const warnSandbox = inspectCodexSandboxConfig(codexEnv.ROOM_HOME, codexEnv);
  assert.equal(warnSandbox.roomWritable, false);
  assert.match(warnSandbox.snippet, /writable_roots/);

  const prevHome = process.env.HOME;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const prevCodexHome = process.env.CODEX_HOME;
  const prevRoomHome = process.env.ROOM_HOME;
  try {
    process.env.HOME = codexEnv.HOME;
    process.env.XDG_CONFIG_HOME = codexEnv.XDG_CONFIG_HOME;
    process.env.CODEX_HOME = codexHome;
    process.env.ROOM_HOME = codexEnv.ROOM_HOME;
    const reportWarn = await doctor(bridge, false);
    const sandboxCheck = reportWarn.checks.find((c) => c.name === 'codex_sandbox');
    assert.equal(sandboxCheck?.status, 'warn');
    assert.match(formatDoctor(reportWarn), /writable_roots/);

    writeFileSync(configPath, `sandbox_mode = "workspace-write"\n\n[sandbox_workspace_write]\nwritable_roots = [${JSON.stringify(codexEnv.ROOM_HOME)}]\n`);
    const okSandbox = inspectCodexSandboxConfig(codexEnv.ROOM_HOME, codexEnv);
    assert.equal(okSandbox.roomWritable, true);
    const reportOk = await doctor(bridge, false);
    assert.equal(reportOk.checks.find((c) => c.name === 'codex_sandbox')?.status, 'ok');
  } finally {
    process.env.HOME = prevHome;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevRoomHome === undefined) delete process.env.ROOM_HOME;
    else process.env.ROOM_HOME = prevRoomHome;
  }
});

test('onboarding ergonomics: safe room reply auto-allow, ensureCodexRoomWritable, and Bot /who /to /status /usg /help commands', async (t) => {
  const env = makeTempEnv(t);

  // 1. Safe local room commands auto-allow in agy gate hook; shell chaining / outbound commands stay gated
  assert.equal(isSafeLocalRoomCommand("~/.local/bin/room reply 1234 '已处理完成（无问题）'", env), true);
  assert.equal(isSafeLocalRoomCommand('room who --json', env), true);
  assert.equal(isSafeLocalRoomCommand('room inbox --json', env), true);
  assert.equal(isSafeLocalRoomCommand('room doctor --json', env), true);
  assert.equal(isSafeLocalRoomCommand('room doctor --fix', env), false);
  assert.equal(isSafeLocalRoomCommand('room lark send -- --text hi', env), false);
  assert.equal(isSafeLocalRoomCommand('room dm worker hello', env), false);
  assert.equal(isSafeLocalRoomCommand('room reply 1234 ok && rm -rf /', env), false);
  assert.equal(isSafeLocalRoomCommand('room reply 1234 "$(whoami)"', env), false);
  assert.equal(isSafeLocalRoomCommand('room reply 1234 ok > /tmp/out', env), false);

  const safePayload = {
    conversationId: 'conv-safe',
    toolCall: { name: 'run_command', args: { CommandLine: "room reply req-1 '已完成'", BypassSandbox: true } }
  };
  assert.equal(isAutoAllowAgyRoomCommand(safePayload, env), true);

  const activeEnv = { ...env, ROOM_GATE_FORCE_ACTIVE: '1' };
  const autoAllowProc = spawn(process.execPath, [cli, 'gate', 'hook', 'agy'], { env: activeEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  let autoOut = '';
  autoAllowProc.stdout.on('data', (c) => (autoOut += c.toString('utf8')));
  autoAllowProc.stdin.end(JSON.stringify(safePayload));
  assert.equal(await new Promise((r) => autoAllowProc.on('close', r)), 0);
  assert.equal(JSON.parse(autoOut.trim()).decision, 'allow');
  assert.equal(listInterventions({}, env).length, 0);

  // 2. ensureCodexRoomWritable safely appends [sandbox_workspace_write].writable_roots with backup
  const codexHome = join(env.HOME, '.codex');
  mkdirSync(codexHome, { recursive: true });
  const cfgPath = join(codexHome, 'config.toml');
  writeFileSync(cfgPath, 'model = "gpt-5"\n\n[sandbox_workspace_write]\nwritable_roots = ["/tmp/existing"]\n');
  const codexEnv = { ...env, CODEX_HOME: codexHome };
  const updatedCfg = ensureCodexRoomWritable(env.ROOM_HOME, codexEnv);
  assert.equal(updatedCfg.changed, true);
  assert.equal(updatedCfg.roomWritable, true);
  assert.ok(readdirSync(codexHome).some((f) => f.startsWith('config.toml.bak.')));
  const cfgText = readFileSync(cfgPath, 'utf8');
  assert.match(cfgText, /\/tmp\/existing/);
  assert.equal(ensureCodexRoomWritable(env.ROOM_HOME, codexEnv).changed, false);

  // 3. room watch rejects Feishu IDs with clear room lark watch guidance
  let watchErr = '';
  try {
    await run(process.execPath, [cli, 'watch', 'om_abc123'], { env });
    assert.fail('Expected room watch om_abc123 to fail');
  } catch (error) {
    watchErr = String(error.stderr || error.message);
  }
  assert.match(watchErr, /room lark watch om_abc123/);

  // 4. Hub Bot built-in commands: /help, /who, /to, /status, /usg
  const worker = new Room('sample:worker', env.ROOM_HOME);
  worker.catalog.rename('alpha');
  t.after(() => worker.close());
  configureHub({ enabled: true, ownerOpenId: 'ou_owner', target: 'alpha' }, env);

  const botReplies = [];
  const botCards = [];
  const patchedCards = [];
  const fakeRun = async (args) => {
    if (args[0] === 'im' && args[1] === 'messages' && args[2] === 'patch') {
      const pIdx = args.indexOf('--params');
      const dIdx = args.indexOf('--data');
      const params = pIdx >= 0 ? JSON.parse(args[pIdx + 1]) : {};
      const data = dIdx >= 0 ? JSON.parse(args[dIdx + 1]) : {};
      patchedCards.push({ messageId: params.message_id, card: JSON.parse(data.content) });
      return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, identity: 'bot', data: {} }) };
    }
    const tIdx = args.indexOf('--text');
    const cIdx = args.indexOf('--content');
    const mtIdx = args.indexOf('--msg-type');
    const msgType = mtIdx >= 0 ? args[mtIdx + 1] : 'text';
    if (msgType === 'interactive' && cIdx >= 0) {
      botCards.push(JSON.parse(args[cIdx + 1]));
    } else {
      const text = tIdx >= 0 ? args[tIdx + 1] : cIdx >= 0 ? JSON.parse(args[cIdx + 1]).text : '';
      botReplies.push(text);
    }
    return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, identity: 'bot', data: { message_id: `om_${botReplies.length + botCards.length}` } }) };
  };

  // Fake native agy (`agy usage --json`) and codex (`codex app-server` account/rateLimits/read) binaries for /usg
  const usgDir = join(env.HOME, 'usg-bin');
  mkdirSync(usgDir, { recursive: true });
  const fakeAgy = join(usgDir, 'agy');
  const fakeCodex = join(usgDir, 'codex');
  writeFileSync(
    fakeAgy,
    [
      '#!' + process.execPath,
      'if (process.argv[2] === "usage") {',
      '  console.log(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [',
      '    { name: "Gemini Models", buckets: [',
      '      { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.7, reset_time: "2026-12-28T03:13:24Z" },',
      '      { id: "gemini-5h", window: "5h", remaining_fraction: 0.475, reset_time: "2026-12-25T16:50:23Z" }',
      '    ] },',
      '    { name: "Claude and GPT models", buckets: [',
      '      { id: "3p-weekly", window: "weekly", remaining_fraction: 0.495, reset_time: "2027-01-01T04:02:38Z" },',
      '      { id: "3p-5h", window: "5h", remaining_fraction: 1 }',
      '    ] }',
      '  ] } } }));',
      '}'
    ].join('\n'),
    { mode: 0o700 }
  );
  writeFileSync(
    fakeCodex,
    [
      '#!' + process.execPath,
      'import { createInterface } from "node:readline";',
      'const rl = createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    console.log(JSON.stringify({ id: msg.id, result: { ok: true } }));',
      '  } else if (msg.method === "account/rateLimits/read") {',
      '    console.log(JSON.stringify({ id: msg.id, result: { rateLimits: { limitId: "codex", planType: "plus", primary: { usedPercent: 12.5, windowDurationMins: 300, resetsAt: 1798275593 }, secondary: { usedPercent: 4.0, windowDurationMins: 10080, resetsAt: 1798275653 } } } }));',
      '  }',
      '});'
    ].join('\n'),
    { mode: 0o700 }
  );

  const sbCodexHome = join(env.HOME, '.codex');
  const sbEnv = { ...env, CODEX_HOME: sbCodexHome, ROOM_AGY_BIN: fakeAgy, ROOM_CODEX_BIN: fakeCodex };
  const deps = { env: sbEnv, run: fakeRun, deliver: async () => ({ code: 0, wake: 'accepted', id: 'm1' }), log: () => {} };

  const mkMsg = (id, content) => ({
    message_id: id,
    chat_id: 'oc_p2p',
    chat_type: 'p2p',
    sender_type: 'user',
    sender_id: 'ou_owner',
    content
  });

  assert.equal((await handleBotMessage(mkMsg('om_cmd_help', '/help'), deps)).handled, 'help');
  assert.match(botReplies.at(-1), /\/usg/);
  assert.match(botReplies.at(-1), /\/clear/);

  const whoRes = await handleBotMessage(mkMsg('om_cmd_who', '/who'), deps);
  assert.equal(whoRes.handled, 'who');
  assert.equal(whoRes.mode, 'card');
  const whoCard = botCards.at(-1);
  assert.equal(whoCard.schema, '2.0');
  assert.equal(whoCard.config.width_mode, 'default');
  const whoCardJson = JSON.stringify(whoCard);
  assert.match(whoCardJson, /<font color='blue'>当前<\/font>/);
  assert.doesNotMatch(whoCardJson, /在线活跃/);
  assert.doesNotMatch(whoCardJson, /已登记待机/);
  assert.doesNotMatch(whoCardJson, /切换默认.*\/to/);
  assert.doesNotMatch(whoCardJson, /定向派单/);
  assert.doesNotMatch(whoCardJson, /离线历史会话/);
  const whoItem = whoCard.body.elements.find((el) => el.tag === 'column_set');
  assert.ok(whoItem, 'expected Card 2.0 list item column_set');
  assert.equal(whoItem.columns[0].background_style, 'blue-50');
  assert.doesNotMatch(JSON.stringify(whoItem), /"tag":"button"/, 'default session should not show switch button');
  const itemText = whoItem.columns[0].elements.map((e) => e.content).join('\n');
  assert.match(itemText, /<text_tag color='neutral'>待机<\/text_tag>/);
  assert.match(itemText, /<text_tag color='violet'>sample<\/text_tag>/);
  assert.match(itemText, /别名.*alpha/);
  assert.match(itemText, /`sample-worker`/);

  assert.equal((await handleBotMessage(mkMsg('om_cmd_to_bad', '/to nonexistent'), deps)).handled, 'to-not-found');
  assert.match(botReplies.at(-1), /未找到会话/);

  assert.equal((await handleBotMessage(mkMsg('om_cmd_to_ok', '/to sample:worker'), deps)).handled, 'to');
  assert.equal(hubState(readState(sbEnv)).target, 'sample:worker');

  assert.equal((await handleBotMessage(mkMsg('om_cmd_status', '/status'), deps)).handled, 'status');
  assert.match(botReplies.at(-1), /默认接单：sample:worker/);

  const fmtReset = (input) => {
    const d = new Date(typeof input === 'number' ? input * 1000 : Date.parse(input));
    const pad = (n) => String(n).padStart(2, '0');
    const mdhm = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return d.getFullYear() !== new Date().getFullYear() ? `${d.getFullYear()}-${mdhm}` : mdhm;
  };
  const usgRes = await handleBotMessage(mkMsg('om_cmd_usg', '/usg'), deps);
  assert.equal(usgRes.handled, 'usg');
  assert.equal(usgRes.mode, 'card');
  const usgCard = botCards.at(-1);
  assert.equal(usgCard.schema, '2.0');
  assert.equal(usgCard.header.title.content, '额度余量');
  const usgSets = usgCard.body.elements.filter((el) => el.tag === 'column_set');
  assert.equal(usgSets.length, 3);
  const geminiText = usgSets[0].columns.flatMap((c) => c.elements.map((e) => e.content)).join('\n');
  assert.match(geminiText, /47\.5%/);
  assert.match(geminiText, new RegExp(`到期 ${fmtReset('2026-12-25T16:50:23Z')}`));
  assert.match(geminiText, /70%/);
  assert.match(geminiText, new RegExp(`到期 ${fmtReset('2026-12-28T03:13:24Z')}`));
  const claudeText = usgSets[1].columns.flatMap((c) => c.elements.map((e) => e.content)).join('\n');
  assert.match(claudeText, /100%/);
  assert.match(claudeText, /满额/);
  assert.match(claudeText, /49\.5%/);
  assert.match(claudeText, new RegExp(`到期 ${fmtReset('2027-01-01T04:02:38Z')}`));
  const codexText = usgSets[2].columns.flatMap((c) => c.elements.map((e) => e.content)).join('\n');
  assert.match(codexText, /87\.5%/);
  assert.match(codexText, new RegExp(`到期 ${fmtReset(1798275593)}`));
  assert.match(codexText, /96%/);
  assert.match(codexText, new RegExp(`到期 ${fmtReset(1798275653)}`));

  const usgAgyRes = await handleBotMessage(mkMsg('om_cmd_usg_agy', '/usg agy'), deps);
  assert.equal(usgAgyRes.handled, 'usg');
  assert.equal(usgAgyRes.mode, 'card');
  assert.equal(botCards.at(-1).body.elements.filter((el) => el.tag === 'column_set').length, 2);

  // When interactive card send fails, /usg agy falls back cleanly to plain text summary
  const textFallbackDeps = {
    ...deps,
    run: async (args) => {
      if (args.includes('interactive')) {
        return { code: 1, stderr: 'card send failed', stdout: '' };
      }
      return fakeRun(args);
    }
  };
  const usgAgyTextRes = await handleBotMessage(mkMsg('om_cmd_usg_agy_text', '/usg agy'), textFallbackDeps);
  assert.equal(usgAgyTextRes.handled, 'usg');
  assert.equal(usgAgyTextRes.mode, 'text');
  const agyOnly = botReplies.at(-1);
  assert.match(agyOnly, /Antigravity · Gemini/);
  assert.match(agyOnly, /Antigravity · Claude$/m);
  assert.doesNotMatch(agyOnly, /GPT/);
  assert.match(agyOnly, /5h 剩余：100%（满额）/);

  // Smart reply routing: short plain replies stay text, structured/markdown replies become Card 2.0
  assert.equal(shouldRenderReplyAsCard('改好了，已生效。'), false);
  assert.equal(shouldRenderReplyAsCard('### 排查结论\n- 根因：缺少环境变量\n- 修复：改用 `SessionStart` 注入'), true);
  const longCode = Array.from({ length: 16 }, (_, i) => `const line${i} = ${i};`).join('\n');
  const replyCard = buildAgentReplyCard(
    `### 已完成修复\n\n【1. 统一收口（integrations/lark/hub.mjs）】\n- 修改 \`hub.mjs\`\n- 补齐单测\n\n【2. 验证与示例代码】\n\`\`\`js\n${longCode}\n\`\`\``,
    {
      target: 'antigravity-6343ab15',
      address: 'antigravity:6343ab15-2d12-4e24-92dc-fbe0039070a9',
      sessionTitle: '1225｜FIX｜绑定飞书Bot与修复命名钩子'
    }
  );
  assert.equal(replyCard.schema, '2.0');
  assert.equal(replyCard.header.title.content, '已完成修复');
  assert.equal(replyCard.header.template, 'turquoise');
  assert.equal(replyCard.header.subtitle.content, '1225｜FIX｜绑定飞书Bot与修复命名钩子');
  assert.equal(replyCard.header.text_tag_list[0].text.content, 'Antigravity');
  const sectionBoxes = replyCard.body.elements.filter((el) => el.tag === 'column_set');
  assert.equal(sectionBoxes.length, 2);
  assert.equal(sectionBoxes[0].columns[0].padding, '0px 12px');
  assert.equal(sectionBoxes[0].columns[0].background_style, undefined);
  assert.match(sectionBoxes[0].columns[0].elements[0].content, /<number_tag>1<\/number_tag>/);
  assert.match(sectionBoxes[0].columns[0].elements[0].content, /<font color='grey'>integrations\/lark\/hub\.mjs<\/font>/);
  assert.equal(sectionBoxes[1].columns[0].background_style, 'grey-50');
  assert.equal(sectionBoxes[1].columns[0].padding, '10px 12px');
  assert.ok(
    sectionBoxes[1].columns[0].elements.some((el) => el.tag === 'collapsible_panel' && el.expanded === false),
    'long code block should collapse into collapsible_panel'
  );

  // 5. Hub Bot /clear: unrestricted headless agy (--dangerously-skip-permissions, no --sandbox),
  //    optional live ConversationService injection, and unrestricted Codex (--dangerously-bypass-approvals-and-sandbox)
  const argvLog = join(sbEnv.HOME, 'clear-argv.jsonl');
  const clearDir = join(sbEnv.HOME, 'clear-bin');
  mkdirSync(clearDir, { recursive: true });
  const clearAgyId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const clearAgyBin = join(clearDir, 'agy');
  writeFileSync(
    clearAgyBin,
    [
      '#!' + process.execPath,
      'const { appendFileSync } = require("node:fs");',
      `appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ bin: "agy", argv: process.argv.slice(2) }) + "\\n");`,
      `console.log(JSON.stringify({ conversation_id: ${JSON.stringify(clearAgyId)}, status: "SUCCESS", response: "已就绪" }));`
    ].join('\n'),
    { mode: 0o700 }
  );
  const clearCodexId = '11111111-2222-4333-8444-555555555555';
  const clearCodexBin = join(clearDir, 'codex');
  writeFileSync(
    clearCodexBin,
    [
      '#!' + process.execPath,
      'const { appendFileSync } = require("node:fs");',
      `appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ bin: "codex", argv: process.argv.slice(2) }) + "\\n");`,
      `console.log(JSON.stringify({ type: "thread.started", thread_id: ${JSON.stringify(clearCodexId)} }));`,
      'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "已就绪" } }));'
    ].join('\n'),
    { mode: 0o700 }
  );
  const clearEnv = { ...sbEnv, ROOM_AGY_BIN: clearAgyBin, ROOM_CODEX_BIN: clearCodexBin, ROOM_LARK_SPAWN_MODE: 'headless' };
  const clearDeps = { ...deps, env: clearEnv };

  // /clear agy arms lazy creation without spawning a dummy turn; first real demand creates the session directly
  const agyClearRes = await handleBotMessage(mkMsg('om_cmd_clear_agy', '/clear agy'), clearDeps);
  assert.equal(agyClearRes.handled, 'clear');
  assert.equal(agyClearRes.host, 'antigravity');
  assert.equal(agyClearRes.unrestricted, true);
  assert.equal(agyClearRes.pending, true);
  assert.equal(agyClearRes.mode, 'lazy');
  assert.equal(existsSync(argvLog), false, '/clear must not invoke agy before first real demand');
  assert.equal(hubState(readState(clearEnv)).target, null);
  assert.equal(hubState(readState(clearEnv)).pendingNewSession?.host, 'antigravity');
  assert.match(botReplies.at(-1), /无沙盒最大权限/);

  // /who and /status clearly show the pending lazy session, and #explicit demand does not consume it
  const whoPendingAgy = await handleBotMessage(mkMsg('om_cmd_who_pending_agy', '/who'), clearDeps);
  assert.equal(whoPendingAgy.handled, 'who');
  assert.match(JSON.stringify(botCards.at(-1)), /待新开 Antigravity 会话/);
  const statusPendingAgy = await handleBotMessage(mkMsg('om_cmd_status_pending_agy', '/status'), clearDeps);
  assert.equal(statusPendingAgy.handled, 'status');
  assert.match(botReplies.at(-1), /待新开 Antigravity 会话/);
  const explicitWhilePending = await handleBotMessage(mkMsg('om_cmd_explicit_pending', '#alpha 临时查一下'), clearDeps);
  assert.equal(explicitWhilePending.handled, 'demand');
  assert.equal(hubState(readState(clearEnv)).pendingNewSession?.host, 'antigravity');

  // First real demand materializes the agy session with the user's real prompt first (no dummy init prompt)
  const agyFirst = await handleBotMessage(mkMsg('om_cmd_clear_agy_first', '检查一下仓库状态'), clearDeps);
  assert.equal(agyFirst.handled, 'demand-agy-fallback');
  assert.equal(agyFirst.unrestricted, true);
  assert.equal(agyFirst.createdFresh, true);
  assert.equal(agyFirst.conversationId, clearAgyId);
  assert.equal(hubState(readState(clearEnv)).target, 'antigravity-aaaaaaaa');
  assert.equal(hubState(readState(clearEnv)).pendingNewSession, null);
  assert.ok(hubState(readState(clearEnv)).unrestrictedSessions.includes('antigravity:' + clearAgyId));

  // Freshly materialized headless agy session is registered (not offline) and immediately visible in /who
  {
    const inspectRoom = new Room(null, clearEnv.ROOM_HOME);
    try {
      const peer = inspectRoom.catalog.list().find((p) => p.address === 'antigravity:' + clearAgyId);
      assert.equal(peer?.status, 'registered');
    } finally {
      inspectRoom.close();
    }
    const whoAfterAgyClear = await handleBotMessage(mkMsg('om_cmd_who_after_clear_agy', '/who'), clearDeps);
    assert.equal(whoAfterAgyClear.handled, 'who');
    assert.equal(whoAfterAgyClear.mode, 'card');
    const cardText = JSON.stringify(botCards.at(-1));
    assert.match(cardText, /<font color='blue'>当前<\/font>/);
    assert.match(cardText, /antigravity-aaaaaaaa/);
    assert.match(cardText, /<font color='grey'>其他<\/font>/);
  }

  // Follow-up message to the /clear agy session resumes --conversation and keeps --dangerously-skip-permissions without --sandbox
  const agyFollowup = await handleBotMessage(mkMsg('om_cmd_clear_agy_msg', '顺便看下 diff'), clearDeps);
  assert.equal(agyFollowup.handled, 'demand-agy-fallback');
  assert.equal(agyFollowup.unrestricted, true);

  // /clear codex arms lazy creation; first real demand runs codex exec, follow-up runs codex exec resume
  const codexClear = await handleBotMessage(mkMsg('om_cmd_clear_codex', '/clear codex'), clearDeps);
  assert.equal(codexClear.handled, 'clear');
  assert.equal(codexClear.host, 'codex');
  assert.equal(codexClear.pending, true);
  assert.equal(codexClear.unrestricted, true);
  assert.equal(hubState(readState(clearEnv)).pendingNewSession?.host, 'codex');

  // Verify /to cancels an armed lazy /clear cleanly, then re-arm /clear codex
  const cancelByTo = await handleBotMessage(mkMsg('om_cmd_to_cancel_clear', '/to antigravity-aaaaaaaa'), clearDeps);
  assert.equal(cancelByTo.handled, 'to');
  assert.equal(hubState(readState(clearEnv)).pendingNewSession, null);
  await handleBotMessage(mkMsg('om_cmd_clear_codex_2', '/clear codex'), clearDeps);

  const codexFirst = await handleBotMessage(mkMsg('om_cmd_clear_codex_first', '跑下测试'), clearDeps);
  assert.equal(codexFirst.handled, 'demand-codex-fallback');
  assert.equal(codexFirst.unrestricted, true);
  assert.equal(codexFirst.createdFresh, true);
  assert.equal(codexFirst.threadId, clearCodexId);
  assert.equal(hubState(readState(clearEnv)).target, 'codex-11111111');
  assert.equal(hubState(readState(clearEnv)).pendingNewSession, null);
  assert.ok(hubState(readState(clearEnv)).unrestrictedSessions.includes('codex:' + clearCodexId));

  // Freshly cleared headless codex session is registered (not offline) and immediately visible in /who
  {
    const inspectRoom = new Room(null, clearEnv.ROOM_HOME);
    try {
      const peer = inspectRoom.catalog.list().find((p) => p.address === 'codex:' + clearCodexId);
      assert.equal(peer?.status, 'registered');
    } finally {
      inspectRoom.close();
    }
    const whoAfterCodexClear = await handleBotMessage(mkMsg('om_cmd_who_after_clear_codex', '/who'), clearDeps);
    assert.equal(whoAfterCodexClear.handled, 'who');
    assert.equal(whoAfterCodexClear.mode, 'card');
    const whoMultiCard = botCards.at(-1);
    const cardText = JSON.stringify(whoMultiCard);
    assert.match(cardText, /codex-11111111/);
    assert.match(cardText, /<font color='blue'>当前<\/font>/);
    assert.match(cardText, /<font color='grey'>其他<\/font>/);
    assert.doesNotMatch(cardText, /在线活跃|已登记待机/);
    assert.doesNotMatch(cardText, /切换默认.*\/to/);
    assert.doesNotMatch(cardText, /离线历史会话/);

    // Non-default sessions carry a "切换" callback button; clicking it runs /to logic and refreshes the card in place
    const itemCards = whoMultiCard.body.elements.filter((el) => el.tag === 'column_set');
    const defaultItem = itemCards.find((el) => JSON.stringify(el).includes('codex-11111111'));
    const agyItem = itemCards.find((el) => JSON.stringify(el).includes('antigravity-aaaaaaaa'));
    assert.ok(defaultItem && agyItem, 'expected both default codex and non-default agy items');
    assert.doesNotMatch(JSON.stringify(defaultItem), /"tag":"button"/);
    const agySwitchRow = agyItem.columns[0].elements.find((el) => el.tag === 'column_set');
    const switchBtn = agySwitchRow?.columns?.[1]?.elements?.[0];
    assert.equal(switchBtn?.tag, 'button');
    assert.equal(switchBtn?.text?.content, '切换');
    assert.deepEqual(switchBtn?.behaviors?.[0], {
      type: 'callback',
      value: { action: 'switch_target', target: 'antigravity-aaaaaaaa' }
    });

    // Non-owner click on switch button is rejected
    const unauthSwitch = await handleCardAction(
      {
        event_id: 'ev_who_switch_bad',
        operator_id: 'ou_stranger',
        message_id: 'om_who_card_1',
        action_value: JSON.stringify(switchBtn.behaviors[0].value)
      },
      clearDeps
    );
    assert.equal(unauthSwitch.ignored, 'unauthorized');
    assert.equal(hubState(readState(clearEnv)).target, 'codex-11111111');

    // Owner clicks switch button -> switches default target, sends /to confirmation, and patches /who card
    const patchBefore = patchedCards.length;
    const okSwitch = await handleCardAction(
      {
        event_id: 'ev_who_switch_ok',
        operator_id: 'ou_owner',
        message_id: 'om_who_card_1',
        action_value: JSON.stringify(switchBtn.behaviors[0].value)
      },
      clearDeps
    );
    assert.equal(okSwitch.handled, 'to');
    assert.equal(okSwitch.target, 'antigravity-aaaaaaaa');
    assert.equal(okSwitch.address, 'antigravity:' + clearAgyId);
    assert.equal(hubState(readState(clearEnv)).target, 'antigravity-aaaaaaaa');
    assert.match(botReplies.at(-1), /已切换默认接单会话为：antigravity-aaaaaaaa/);
    assert.equal(patchedCards.length, patchBefore + 1);
    assert.equal(patchedCards.at(-1).messageId, 'om_who_card_1');
    const refreshedItems = patchedCards.at(-1).card.body.elements.filter((el) => el.tag === 'column_set');
    const refreshedAgy = refreshedItems.find((el) => JSON.stringify(el).includes('antigravity-aaaaaaaa'));
    const refreshedCodex = refreshedItems.find((el) => JSON.stringify(el).includes('codex-11111111'));
    assert.equal(refreshedAgy.columns[0].background_style, 'blue-50');
    assert.doesNotMatch(JSON.stringify(refreshedAgy), /"tag":"button"/);
    assert.equal(refreshedCodex.columns[0].background_style, 'grey-50');
    assert.match(JSON.stringify(refreshedCodex), /"action":"switch_target","target":"codex-11111111"/);

    // Clicking switch button for a missing target mirrors /to not-found behavior
    const missingSwitch = await handleCardAction(
      {
        event_id: 'ev_who_switch_missing',
        operator_id: 'ou_owner',
        message_id: 'om_who_card_1',
        action_value: JSON.stringify({ action: 'switch_target', target: 'nonexistent-peer' })
      },
      clearDeps
    );
    assert.equal(missingSwitch.handled, 'to-not-found');
    assert.match(botReplies.at(-1), /未找到会话/);

    // Restore default target to codex-11111111 for subsequent follow-up assertions
    configureHub({ target: 'codex-11111111' }, clearEnv);
  }

  // Legacy offline default session (without alias) is still shown in /who card and text fallback instead of hidden
  {
    const offlineDefaultId = '22222222-3333-4444-8555-666666666666';
    const offlineDefaultAddr = 'antigravity:' + offlineDefaultId;
    const peers = [
      {
        address: offlineDefaultAddr,
        host: 'antigravity',
        id: 'antigravity-22222222',
        session: offlineDefaultId,
        name: null,
        status: 'offline',
        active: false,
        project: 'Room'
      }
    ];
    const offlineCard = buildHubWhoCard(peers, { ...hubState(readState(clearEnv)), target: 'antigravity-22222222' }, clearEnv);
    const offlineCardText = JSON.stringify(offlineCard);
    assert.match(offlineCardText, /antigravity-22222222/);
    assert.match(offlineCardText, /<font color='blue'>当前<\/font>/);
    assert.doesNotMatch(offlineCardText, /另有 1 个离线历史会话/);

    // /clear sessions are registered with status='registered', so switching away keeps them visible via standard status alone
    const registeredClearPeers = [
      {
        address: offlineDefaultAddr,
        host: 'antigravity',
        id: 'antigravity-22222222',
        session: offlineDefaultId,
        name: null,
        status: 'registered',
        active: false,
        project: 'Room'
      }
    ];
    const switchedAwayCard = buildHubWhoCard(
      registeredClearPeers,
      { ...hubState(readState(clearEnv)), target: 'antigravity-aaaaaaaa', unrestrictedSessions: [] },
      clearEnv
    );
    assert.match(JSON.stringify(switchedAwayCard), /antigravity-22222222/);

    // "当前" + "其他" grouping mixes online and standby sessions in "其他", with online sorted ahead of standby
    const mixedCard = buildHubWhoCard(
      [
        {
          address: offlineDefaultAddr,
          host: 'antigravity',
          id: 'antigravity-22222222',
          session: offlineDefaultId,
          name: null,
          status: 'registered',
          active: false,
          project: 'Room',
          title: '当前无头会话'
        },
        {
          address: 'codex:33333333-4444-4555-8666-777777777777',
          host: 'codex',
          id: 'codex-33333333',
          session: '33333333-4444-4555-8666-777777777777',
          name: null,
          status: 'registered',
          active: false,
          project: 'Room',
          title: '其他待机会话'
        },
        {
          address: 'antigravity:44444444-5555-4666-8777-888888888888',
          host: 'antigravity',
          id: 'antigravity-44444444',
          session: '44444444-5555-4666-8777-888888888888',
          name: null,
          status: 'available',
          active: true,
          project: 'Room',
          title: '其他在线会话'
        }
      ],
      { ...hubState(readState(clearEnv)), target: 'antigravity-22222222' },
      clearEnv
    );
    const mixedItems = mixedCard.body.elements.filter((el) => el.tag === 'column_set');
    assert.equal(mixedItems.length, 3);
    assert.match(JSON.stringify(mixedItems[0]), /当前无头会话/);
    assert.equal(mixedItems[0].columns[0].background_style, 'blue-50');
    assert.match(JSON.stringify(mixedItems[1]), /其他在线会话/);
    assert.match(JSON.stringify(mixedItems[1]), /<text_tag color='turquoise'>在线<\/text_tag>/);
    assert.match(JSON.stringify(mixedItems[2]), /其他待机会话/);
    assert.match(JSON.stringify(mixedItems[2]), /<text_tag color='neutral'>待机<\/text_tag>/);
    assert.doesNotMatch(JSON.stringify(mixedCard), /别名.*—/, 'sessions without alias should omit placeholder');

    const inspectRoom = new Room(null, clearEnv.ROOM_HOME);
    try {
      inspectRoom.catalog.db.prepare('INSERT OR IGNORE INTO peers(address) VALUES(?)').run(offlineDefaultAddr);
      inspectRoom.catalog.db
        .prepare("INSERT OR REPLACE INTO room_activity(address, status, observed_at, cwd, pid) VALUES(?, 'offline', ?, ?, NULL)")
        .run(offlineDefaultAddr, Date.now(), clearEnv.HOME);
    } finally {
      inspectRoom.close();
    }
    configureHub({ target: 'antigravity-22222222' }, clearEnv);
    const textFallbackDeps = {
      ...clearDeps,
      run: async (args) => {
        if (args.includes('interactive')) {
          return { stdout: JSON.stringify({ ok: false, error: { message: 'card disabled' } }), stderr: '', code: 1 };
        }
        return clearDeps.run(args);
      }
    };
    const whoTextRes = await handleBotMessage(mkMsg('om_cmd_who_offline_default_text', '/who'), textFallbackDeps);
    assert.equal(whoTextRes.handled, 'who');
    assert.equal(whoTextRes.mode, 'text');
    assert.match(botReplies.at(-1), /antigravity-22222222 ★默认/);
    configureHub({ target: 'codex-11111111' }, clearEnv);
  }

  const codexFollowup = await handleBotMessage(mkMsg('om_cmd_clear_codex_msg', '再跑一遍'), clearDeps);
  assert.equal(codexFollowup.handled, 'demand-codex-fallback');
  assert.equal(codexFollowup.unrestricted, true);

  const recorded = readFileSync(argvLog, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(recorded.length, 4);
  // First agy call creates the session using the real user prompt first (no dummy init prompt, no --conversation)
  assert.equal(recorded[0].argv.includes('--conversation'), false);
  assert.ok(recorded[0].argv.includes('--dangerously-skip-permissions'));
  assert.equal(recorded[0].argv.includes('--sandbox'), false);
  assert.ok(recorded[0].argv[recorded[0].argv.indexOf('-p') + 1].startsWith('检查一下仓库状态'));
  // Second agy call resumes --conversation with unrestricted flags
  assert.ok(recorded[1].argv.includes('--conversation') && recorded[1].argv.includes(clearAgyId));
  assert.ok(recorded[1].argv.includes('--dangerously-skip-permissions'));
  assert.equal(recorded[1].argv.includes('--sandbox'), false);
  // First codex call creates the thread using the real user prompt first
  assert.ok(recorded[2].argv.includes('exec') && recorded[2].argv.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.equal(recorded[2].argv.includes('resume'), false);
  assert.ok(recorded[2].argv.at(-1).startsWith('跑下测试'));
  // Second codex call resumes the thread with unrestricted flags
  assert.ok(recorded[3].argv.includes('resume') && recorded[3].argv.includes('--dangerously-bypass-approvals-and-sandbox'));

  // Optional live ConversationService creation when explicitly injected
  const newAgyId = '99999999-1111-4222-8333-444444444444';
  const liveClear = await createFreshHubSession({
    host: 'agy',
    env: clearEnv,
    deps: {
      createAgySession: async () => ({ ok: true, conversationId: newAgyId, address: 'antigravity:' + newAgyId, cwd: clearEnv.HOME, mode: 'live' })
    }
  });
  assert.equal(liveClear.ok, true);
  assert.equal(liveClear.mode, 'live');
  assert.equal(hubState(readState(clearEnv)).target, 'antigravity-99999999');
});

test('quota and turn-error alerts: live agy Stop hook, live agy idle fallback, live codex rollout error, and headless non-zero JSON errors', async (t) => {
  const env = makeTempEnv(t);
  const convId = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
  const agyAddr = `antigravity:${convId}`;
  const agyTarget = `antigravity-${convId.slice(0, 8)}`;

  // 1. Live Antigravity Stop hook on ERROR (quota exhausted) replies once and ignores normal stops
  {
    const hubRoom = new Room('bridge:lark', env.ROOM_HOME);
    const demandId = 'demand-agy-stop-quota-1';
    try {
      hubRoom.catalog.db.prepare('INSERT OR IGNORE INTO peers(address) VALUES(?)').run(agyAddr);
      await hubRoom.send(agyAddr, '帮我看看这个报错', demandId, { noWake: true });
    } finally {
      hubRoom.close();
    }

    const normalStop = await handleAgyStopHook({ hookEventName: 'Stop', conversationId: convId, terminationReason: 'NO_TOOL_CALL' }, env);
    assert.equal(normalStop.replied, false);
    assert.equal(normalStop.reason, 'normal-stop');

    const quotaStop = await handleAgyStopHook(
      {
        hookEventName: 'Stop',
        conversationId: convId,
        terminationReason: 'ERROR',
        error:
          'transport error (ResourceExhausted, HTTP 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h17m50s.'
      },
      env
    );
    assert.equal(quotaStop.replied, true);
    assert.equal(quotaStop.messageId, demandId);

    // Idempotent: second Stop hook does not duplicate reply
    const dupStop = await handleAgyStopHook(
      { hookEventName: 'Stop', conversationId: convId, terminationReason: 'ERROR', error: 'HTTP 429' },
      env
    );
    assert.equal(dupStop.replied, false);

    const checkRoom = new Room(null, env.ROOM_HOME);
    try {
      const reply = checkRoom.catalog.db.prepare('SELECT body FROM messages WHERE reply_to = ?').get(demandId);
      assert.match(reply?.body || '', /额度已用完/);
      assert.match(reply?.body || '', /1h17m50s/);
    } finally {
      checkRoom.close();
    }
  }

  // 2. Live Antigravity syncHubReplies fallback: detects RUN_STATE_IDLE + CLI log ResourceExhausted error
  {
    const fbEnv = makeTempEnv(t);
    mkdirSync(fbEnv.ROOM_HOME, { recursive: true });
    const agyHome = join(fbEnv.HOME, '.gemini', 'antigravity-cli');
    mkdirSync(join(agyHome, 'log'), { recursive: true });
    mkdirSync(join(agyHome, 'brain', convId, '.system_generated', 'logs'), { recursive: true });

    let currentRunState = 'RUN_STATE_RUNNING';
    const server = createServer((req, res) => {
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: convId,
            state: { runState: currentRunState, updateTime: new Date(Date.now() - 5000).toISOString() }
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const port = server.address().port;

    registerAntigravityEndpoint(agyAddr, fbEnv.ROOM_HOME, {
      ...fbEnv,
      ANTIGRAVITY_CONVERSATION_ID: convId,
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-test-token'
    });

    const demandId = 'demand-agy-idle-429';
    const demandAt = Date.now() - 10_000;
    const errDate = new Date(demandAt + 1500);
    const pad = (n) => String(n).padStart(2, '0');
    const logName = `cli-${errDate.getFullYear()}${pad(errDate.getMonth() + 1)}${pad(errDate.getDate())}_193157.log`;
    const glogLine = `E${pad(errDate.getMonth() + 1)}${pad(errDate.getDate())} ${pad(errDate.getHours())}:${pad(errDate.getMinutes())}:${pad(errDate.getSeconds())}.963211  134718 errorreport.go:271] agent executor error: generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h17m50s.: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 1h17m50s.\n`;
    writeFileSync(join(agyHome, 'log', logName), glogLine, 'utf8');
    writeFileSync(
      join(agyHome, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `消息 ID: ${demandId}` }) + '\n',
      'utf8'
    );

    const botMsgs = [];
    const mockRun = async (args) => {
      const textIdx = args.indexOf('--text');
      const contentIdx = args.indexOf('--content');
      if (textIdx >= 0) botMsgs.push(args[textIdx + 1]);
      else if (contentIdx >= 0) botMsgs.push(JSON.parse(args[contentIdx + 1]).text);
      return { stdout: JSON.stringify({ ok: true, data: { message_id: `om_${botMsgs.length}` } }), stderr: '', code: 0 };
    };
    configureHub(
      {
        enabled: true,
        ownerOpenId: 'ou_quota_owner',
        target: agyTarget,
        pendingDemands: [{ id: demandId, target: agyTarget, address: agyAddr, at: demandAt }]
      },
      fbEnv
    );

    // While RUN_STATE_RUNNING, must not alert prematurely
    const whileRunning = await syncHubReplies({ env: fbEnv, run: mockRun, agyErrorGraceMs: 1000 });
    assert.equal(whileRunning.forwarded, 0);
    assert.equal(botMsgs.length, 0);

    // Once RUN_STATE_IDLE with quota error in CLI log, notifies Feishu once and clears pendingDemands
    currentRunState = 'RUN_STATE_IDLE';
    const afterIdle = await syncHubReplies({ env: fbEnv, run: mockRun, agyErrorGraceMs: 1000 });
    assert.equal(afterIdle.forwarded, 1);
    assert.equal(botMsgs.length, 1);
    assert.match(botMsgs[0], /额度已用完/);
    assert.match(botMsgs[0], /约 1h17m50s 后重置/);
    assert.equal(hubState(readState(fbEnv)).pendingDemands.length, 0);

    // Background task guard: when MODEL step exists and no executor error exists, RUN_STATE_IDLE must NOT false-alarm
    const bgDemandId = 'demand-agy-bg-running';
    rmSync(join(agyHome, 'log', logName), { force: true });
    writeFileSync(
      join(agyHome, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 2, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `消息 ID: ${bgDemandId}` }),
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '后台跑测试中…' })
      ].join('\n') + '\n',
      'utf8'
    );
    configureHub(
      { pendingDemands: [{ id: bgDemandId, target: agyTarget, address: agyAddr, at: Date.now() - 20_000 }] },
      fbEnv
    );
    const bgRes = await syncHubReplies({ env: fbEnv, run: mockRun, agyErrorGraceMs: 1000 });
    assert.equal(bgRes.forwarded, 0);
    assert.equal(botMsgs.length, 1);
  }

  // 3. Live Codex rollout task_complete.error (usage_limit_exceeded) forwards Chinese quota alert to Feishu
  {
    const cxEnv = makeTempEnv(t);
    const threadId = '11112222-3333-4444-8555-666677778888';
    const codexAddr = `codex:${threadId}`;
    const demandId = 'demand-codex-quota-1';
    const sessDir = join(cxEnv.HOME, '.codex', 'sessions', '2026', '12', '26');
    mkdirSync(sessDir, { recursive: true });
    const rolloutPath = join(sessDir, `rollout-2026-12-26T00-00-00-${threadId}.jsonl`);
    writeFileSync(
      rolloutPath,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: threadId, cwd: cxEnv.HOME } }),
        JSON.stringify({
          timestamp: '2026-12-26T00:00:01.000Z',
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `消息 ID: ${demandId}\n请帮我看下` }] }
        }),
        JSON.stringify({
          timestamp: '2026-12-26T00:00:03.000Z',
          type: 'event_msg',
          payload: {
            type: 'task_complete',
            last_agent_message: null,
            error: {
              message: 'You’ve hit your usage limit. Upgrade to Plus to continue using Codex, or try again at 2:49 PM.',
              codex_error_info: 'usage_limit_exceeded'
            }
          }
        })
      ].join('\n') + '\n',
      'utf8'
    );

    const extracted = extractCodexRolloutReply(rolloutPath, demandId);
    assert.equal(extracted?.text, null);
    assert.equal(extracted?.errorCode, 'usage_limit_exceeded');
    assert.match(extracted?.error || '', /usage limit/i);

    const botMsgs = [];
    const mockRun = async (args) => {
      const textIdx = args.indexOf('--text');
      const contentIdx = args.indexOf('--content');
      if (textIdx >= 0) botMsgs.push(args[textIdx + 1]);
      else if (contentIdx >= 0) botMsgs.push(JSON.parse(args[contentIdx + 1]).text);
      return { stdout: JSON.stringify({ ok: true, data: { message_id: `om_cx_${botMsgs.length}` } }), stderr: '', code: 0 };
    };
    configureHub(
      {
        enabled: true,
        ownerOpenId: 'ou_cx_owner',
        target: 'codex-11112222',
        pendingDemands: [{ id: demandId, target: 'codex-11112222', address: codexAddr, at: Date.now() - 10_000 }]
      },
      cxEnv
    );
    const res = await syncHubReplies({ env: cxEnv, run: mockRun, rolloutGraceMs: 0 });
    assert.equal(res.forwarded, 1);
    assert.equal(botMsgs.length, 1);
    assert.match(botMsgs[0], /Codex 额度已用完/);
    assert.match(botMsgs[0], /预计 2:49 PM 重置/);
    assert.equal(hubState(readState(cxEnv)).pendingDemands.length, 0);
  }

  // 4. Headless agy -p / codex exec non-zero exit preserves structured stdout JSON quota errors
  {
    const binDir = join(env.HOME, 'quota-bin');
    mkdirSync(binDir, { recursive: true });
    const fakeAgy = join(binDir, 'agy');
    const fakeCodex = join(binDir, 'codex');
    writeFileSync(
      fakeAgy,
      `#!${process.execPath}\nconsole.log(JSON.stringify({ status: 'ERROR', error: 'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 35m10s.' }));\nprocess.exit(1);\n`,
      'utf8'
    );
    writeFileSync(
      fakeCodex,
      `#!${process.execPath}\nconsole.log(JSON.stringify({ type: 'turn.failed', error: { message: 'You have hit your usage limit. Please try again at 3:15 PM.' } }));\nprocess.exit(1);\n`,
      'utf8'
    );
    chmodSync(fakeAgy, 0o755);
    chmodSync(fakeCodex, 0o755);

    const agyRes = await runAgyConversation({ bin: fakeAgy, conversationId: convId, prompt: 'hi', cwd: env.HOME, env });
    assert.equal(agyRes.ok, false);
    assert.match(agyRes.error, /RESOURCE_EXHAUSTED.*Resets in 35m10s/);
    assert.match(formatHostTurnError(agyRes.error, { target: agyTarget, host: 'antigravity' }), /额度已用完.*约 35m10s 后重置/);

    const codexRes = await runCodexConversation({ bin: fakeCodex, threadId: '11112222-3333-4444-8555-666677778888', prompt: 'hi', cwd: env.HOME, env });
    assert.equal(codexRes.ok, false);
    assert.match(codexRes.error, /usage limit.*3:15 PM/);
    assert.match(formatHostTurnError(codexRes.error, { target: 'codex-11112222', host: 'codex' }), /Codex 额度已用完.*预计 3:15 PM 重置/);
  }
});
