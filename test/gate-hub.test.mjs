import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  buildAgyInterventionSpec,
  cancelIntervention,
  createIntervention,
  formatAgyHookDecision,
  getIntervention,
  installAgyGateHook,
  listInterventions,
  resolveIntervention,
  waitIntervention
} from '../lib/gate.mjs';
import { stripHostSessionEnv } from '../lib/identity.mjs';
import { Room } from '../lib/room.mjs';
import {
  buildApprovalCard,
  configureHub,
  handleBotMessage,
  handleCardAction,
  hubState,
  parseCustomGateReply,
  parseDemandRouting,
  syncApprovalCard
} from '../integrations/lark/hub.mjs';
import { readState } from '../integrations/lark/lark.mjs';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));

function makeTempEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'room-gate-hub-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return stripHostSessionEnv(process.env, {
    HOME: dir,
    ROOM_HOME: join(dir, '.room'),
    ROOM_SESSION: 'sample:worker'
  });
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

  // Normal sandboxed run_command and read_file are ignored
  assert.equal(
    buildAgyInterventionSpec({ toolCall: { name: 'run_command', args: { CommandLine: 'ls -la', BypassSandbox: false } } }),
    null
  );
  assert.equal(buildAgyInterventionSpec({ toolCall: { name: 'read_file', args: { Path: '/tmp/a' } } }), null);

  // BypassSandbox: true -> approval
  const approvalSpec = buildAgyInterventionSpec({
    conversationId: 'conv-1',
    cwd: '/Users/me/work/fe-mall',
    toolCall: { name: 'run_command', args: { CommandLine: 'git push origin main', BypassSandbox: true, toolSummary: 'Push main' } }
  });
  assert.equal(approvalSpec.kind, 'approval');
  assert.equal(approvalSpec.project, 'fe-mall');
  assert.equal(approvalSpec.session, 'antigravity:conv-1');
  assert.equal(formatAgyHookDecision(approvalSpec, { status: 'resolved', item: { id: 'G-1', decision: 'allow' } }).decision, 'allow');
  assert.equal(formatAgyHookDecision(approvalSpec, { status: 'timeout', item: { id: 'G-1' } }).decision, 'deny');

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

  // End-to-end hook process execution via stdin -> resolved externally -> stdout decision JSON
  const hookProc = spawn(process.execPath, [cli, 'gate', 'hook', 'agy'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let hookOut = '';
  hookProc.stdout.on('data', (c) => (hookOut += c.toString('utf8')));
  hookProc.stdin.end(
    JSON.stringify({
      conversationId: 'conv-live',
      cwd: '/Users/me/work/Room',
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

  // Install / uninstall hooks.json preserves existing hooks and never creates ~/.claude
  const cfgDir = join(env.HOME, '.gemini', 'config');
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(join(cfgDir, 'hooks.json'), JSON.stringify({ custom: { Stop: [] } }, null, 2));

  const installed = installAgyGateHook('install', {}, env);
  assert.equal(installed.changed, true);
  assert.equal(existsSync(join(env.HOME, '.claude')), false);
  assert.ok(readdirSync(cfgDir).some((f) => f.startsWith('hooks.json.bak.')));
  const hooksAfter = JSON.parse(readFileSync(installed.target, 'utf8'));
  assert.ok(hooksAfter.custom);
  assert.equal(hooksAfter['room-gate'].PreToolUse[0].matcher, 'run_command|ask_question');

  const uninstalled = installAgyGateHook('uninstall', {}, env);
  assert.equal(uninstalled.changed, true);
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
