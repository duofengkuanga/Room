// Adapted from Open Cross-session src/lark-cli.ts & src/lark-hooks.ts, Copyright (c) 2026 leeguooooo, MIT. See ../lan/LICENSE.upstream.
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { atomicWriteFile, atomicWriteJson, safeUpdateJsonFile } from '../../lib/fs-store.mjs';
import { getAwayMode, listInterventions } from '../../lib/gate.mjs';
import { assertAllowedHost, assertAllowedRuntime, currentSession, isStandaloneRuntime, stripHostSessionEnv } from '../../lib/identity.mjs';
import { processIdentity, processOwnsLease } from '../../lib/process-owner.mjs';
import { Room } from '../../lib/room.mjs';
import { outputMode, singleLine } from '../../lib/terminal-output.mjs';
import {
  CHAT_ID_RE,
  LARK_DEFAULT_INTERVAL_S,
  LARK_DEFAULT_TTL_MS,
  LARK_SENDER,
  MESSAGE_ID_RE,
  PROFILE_RE,
  THREAD_ID_RE,
  isExternalChatError,
  larkCliPath,
  larkCliRunner,
  larkDir,
  larkExtRunner,
  larkHookContext,
  larkProfile,
  parseLarkJson,
  pollOnce,
  pollerLogPath,
  pollerPath,
  readState,
  registerWatch,
  removeWatch,
  settleInflight
} from './lark.mjs';
import {
  LOOP_LIMIT,
  addAsk,
  beginSend,
  endSend,
  joinParty,
  leaveParty,
  party,
  pollParty,
  resumeParty,
  sendCount,
  withMentions
} from './party.mjs';
import { configureHub, hubState, startHubController } from './hub.mjs';

const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,200}$/;
const DURATION_RE = /^(\d{1,4})(m|h|d)$/;
const EMOJI_RE = /^[A-Za-z0-9_]{1,64}$/;
const DEFAULT_ACK_EMOJI = 'OnIt';
const UNIT = { m: 60_000, h: 3_600_000, d: 86_400_000 };
const IDLE_EXIT_MS = 30 * 60_000;
const AUTOSTART_LABEL = 'com.duofengkuanga.room.lark';
const LOG_ROTATE_BYTES = 1024 * 1024;
const roomCliEntry = fileURLToPath(new URL('../../bin/room.mjs', import.meta.url));

export const larkUsage = [
  '用法  room lark [--profile <名称>] <子命令> [选项]',
  '',
  '  send [--to 会话] [--for 24h] [--wide] [--once] -- <lark-cli 参数>',
  '  reply [--to 会话] [--for 24h] [--once] -- <lark-cli 参数>',
  '  watch <om_id> [--to 会话] [--for 24h] [--as user|bot] [--wide] [--once]',
  '  unwatch <om_id>  |  list [--json] [--verbose]',
  '  start [--interval 20]  |  serve [--interval 20] [--once]  |  stop  |  status [--json]',
  '  hub on [--to 会话] [--owner ou_...]  |  hub off  |  hub status [--json]',
  '  autostart on|off',
  '  hook [install|uninstall] [codex|agy|all]',
  '  party join <oc_id> [--to 会话] [--keep] [--mention-only] [--all]',
  '  party leave <oc_id>  |  list [--json] [--verbose]  |  resume <oc_id>  |  read <oc_id> [--limit 20]',
  '  party send <oc_id> [--reply-to om_id] [--ask] [--as-is] -- <正文>'
].join('\n');

function roomSelfCommand(env = process.env) {
  return isStandaloneRuntime(env) ? [process.execPath] : [process.execPath, roomCliEntry];
}

export function larkEnvironment(env = process.env) {
  return stripHostSessionEnv(env, { ROOM_SESSION: `bridge:${LARK_SENDER}` });
}

function parseTtl(value) {
  if (value === undefined) return LARK_DEFAULT_TTL_MS;
  const match = DURATION_RE.exec(value);
  const ms = match === null ? 0 : Number(match[1]) * UNIT[match[2]];
  if (ms < 60_000 || ms > 30 * 86_400_000) throw new Error('无效的监听时长：' + value + '（例如 30m、24h、7d）');
  return ms;
}

function parseInterval(value) {
  if (value === undefined) return LARK_DEFAULT_INTERVAL_S;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 5 || n > 3600) throw new Error('轮询间隔需为 5–3600 秒的整数：' + value);
  return n;
}

function parseAs(value) {
  if (value === undefined) return 'user';
  if (value !== 'user' && value !== 'bot') throw new Error('--as 仅支持 user 或 bot：' + value);
  return value;
}

function resolveOwner(explicit, env = process.env) {
  if (explicit !== undefined) {
    assertAllowedHost(explicit.split(':', 1)[0]);
    if (!OWNER_RE.test(explicit) || explicit.toLowerCase() === LARK_SENDER) {
      throw new Error('无效的目标会话地址：' + explicit);
    }
    return explicit;
  }
  const session = currentSession(env);
  if (!session) throw new Error('当前未识别到会话，请先 room join 或传入 --to <会话地址>');
  const room = new Room(session, env.ROOM_HOME);
  try {
    return room.session;
  } finally {
    room.close();
  }
}

function readPoller(env = process.env) {
  try {
    const record = JSON.parse(readFileSync(pollerPath(env), 'utf8'));
    if (!Number.isInteger(record?.pid) || record.pid <= 0) return null;
    if (!processOwnsLease(record.pid, record.process_identity ?? null, record.started)) return null;
    return record;
  } catch {
    return null;
  }
}

function writePoller(record, env = process.env) {
  mkdirSync(larkDir(env), { recursive: true, mode: 0o700 });
  atomicWriteJson(pollerPath(env), record, { mode: 0o600, pretty: false });
}

function appendPollerLog(line, env = process.env) {
  const path = pollerLogPath(env);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    if (statSync(path).size > LOG_ROTATE_BYTES) renameSync(path, path + '.1');
  } catch {}
  try {
    appendFileSync(path, `${new Date().toISOString()} ${singleLine(line).slice(0, 500)}\n`, { mode: 0o600 });
  } catch {}
}

function xmlEscape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function larkAutostartPlan(env = process.env, home = homedir()) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return null;
  const profile = larkProfile(env);
  const label = profile ? `${AUTOSTART_LABEL}.${profile}` : AUTOSTART_LABEL;
  const cmd = [...roomSelfCommand(env), 'lark', 'serve'];
  const envEntries = [];
  if (typeof env.ROOM_HOME === 'string' && env.ROOM_HOME !== '') envEntries.push(['ROOM_HOME', env.ROOM_HOME]);
  if (profile) envEntries.push(['ROOM_LARK_PROFILE', profile]);
  if (typeof env.ROOM_LARK_ACK_EMOJI === 'string' && env.ROOM_LARK_ACK_EMOJI.trim() !== '') {
    envEntries.push(['ROOM_LARK_ACK_EMOJI', env.ROOM_LARK_ACK_EMOJI.trim()]);
  }
  if (typeof env.PATH === 'string' && env.PATH !== '' && !/[\r\n\0]/.test(env.PATH)) envEntries.push(['PATH', env.PATH]);
  const envBlock = envEntries.length
    ? `  <key>EnvironmentVariables</key>\n  <dict>\n${envEntries.map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`).join('\n')}\n  </dict>\n`
    : '';
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${cmd.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join('\n')}
  </array>
${envBlock}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`;
  return {
    kind: 'file',
    path: join(home, 'Library', 'LaunchAgents', `${label}.plist`),
    content
  };
}

function autostartState(plan) {
  if (!plan) return null;
  try {
    return readFileSync(plan.path, 'utf8') === plan.content ? 'on' : 'stale';
  } catch (error) {
    if (error.code === 'ENOENT') return 'off';
    throw error;
  }
}

async function ensurePoller(interval = LARK_DEFAULT_INTERVAL_S, env = process.env) {
  const running = readPoller(env);
  if (running) return running.pid;
  mkdirSync(larkDir(env), { recursive: true, mode: 0o700 });
  const [cmd, ...baseArgs] = roomSelfCommand(env);
  const childEnv = larkEnvironment(env);
  delete childEnv.BUN_BE_BUN;
  const child = spawn(cmd, [...baseArgs, 'lark', 'serve', '--interval', String(interval)], {
    detached: true,
    stdio: 'ignore',
    env: childEnv
  });
  child.unref();
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const state = readPoller(env);
    if (state && state.pid === child.pid) return state.pid;
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return readPoller(env)?.pid ?? null;
}

function runRoomDm(owner, text, env) {
  const [cmd, ...baseArgs] = roomSelfCommand(env);
  const childEnv = larkEnvironment(env);
  delete childEnv.BUN_BE_BUN;
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const child = spawn(cmd, [...baseArgs, 'dm', '--json', '--', owner, text], {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {}
      if (!settled) {
        settled = true;
        resolve({ code: 'timeout', wake: null, id: null });
      }
    }, 30_000);
    child.stdout.on('data', (chunk) => {
      if (stdout.length < 256 * 1024) stdout += chunk.toString('utf8');
    });
    child.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: null, wake: null, id: null });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let wake = null;
      let id = null;
      try {
        const parsed = JSON.parse(stdout.trim());
        if (typeof parsed?.wake === 'string') wake = parsed.wake;
        else if (typeof parsed?.delivery === 'string') wake = parsed.delivery;
        if (typeof parsed?.id === 'string' && parsed.id) id = parsed.id;
      } catch {}
      resolve({ code: code ?? 1, wake, id });
    });
  });
}

function parseRawJson(result) {
  const raw = (result?.stdout ?? '').trim();
  const candidates = raw ? [raw, ...raw.split('\n').reverse()] : [];
  for (const line of candidates) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

async function selfIds(run) {
  let raw = parseRawJson(await run(['auth', 'status', '--json']));
  if (!raw || raw.ok === false) {
    raw = parseRawJson(await run(['auth', 'status', '--format', 'json']));
  }
  if (!raw || raw.ok === false) return {};
  const data = raw.ok === true && raw.data && typeof raw.data === 'object' ? raw.data : raw;
  const userObj = data.identities?.user && typeof data.identities.user === 'object' ? data.identities.user : null;
  const str = (v) => (typeof v === 'string' && v !== '' ? v : undefined);
  return {
    user: str(userObj?.openId) ?? str(userObj?.open_id) ?? str(data.open_id) ?? str(data.user_open_id) ?? str(data.openId),
    bot: str(data.app_id) ?? str(data.appId),
    tenant: str(data.tenant_key) ?? str(data.tenantKey) ?? str(userObj?.tenantKey) ?? str(userObj?.tenant_key)
  };
}

async function detectProfile(env) {
  const bin = larkCliPath(env);
  if (!bin) return null;
  const run = larkCliRunner(bin, env, 5000, { includeProfile: false });
  const raw = parseRawJson(await run(['whoami']));
  if (!raw || raw.ok === false) return null;
  const data = raw.ok === true && raw.data && typeof raw.data === 'object' ? raw.data : raw;
  const name = typeof data.profile === 'string' ? data.profile.trim() : '';
  return name && PROFILE_RE.test(name) ? name : null;
}

async function resolveScopedEnv(explicitProfile, env) {
  if (explicitProfile !== undefined) {
    const name = String(explicitProfile).trim();
    if (!PROFILE_RE.test(name)) throw new Error('无效的飞书 Profile 名称: ' + explicitProfile);
    return { ...env, ROOM_LARK_PROFILE: name };
  }
  if (larkProfile(env) !== null) return env;
  const detected = await detectProfile(env);
  return detected ? { ...env, ROOM_LARK_PROFILE: detected } : env;
}

function loadSessionLabels(env) {
  const map = new Map();
  try {
    const room = new Room(null, env.ROOM_HOME);
    try {
      for (const peer of room.catalog.list()) {
        map.set(peer.address, { name: peer.name || null, id: peer.id || null, cwd: peer.cwd || null });
      }
    } finally {
      room.close();
    }
  } catch {}
  return map;
}

function formatOwner(owner, labels) {
  const info = labels.get(owner);
  return singleLine(info?.name || info?.id || owner);
}

async function runWithExternalFallback(run, args, env) {
  const primary = await run(args);
  const parsedPrimary = parseLarkJson(primary);
  if (parsedPrimary.ok && primary.code === 0) return { result: primary, parsed: parsedPrimary, usedExt: false };
  if (isExternalChatError(parsedPrimary)) {
    const ext = larkExtRunner(env);
    if (ext) {
      const fallback = await ext(args);
      const parsedFallback = parseLarkJson(fallback);
      return { result: fallback, parsed: parsedFallback, usedExt: true };
    }
  }
  return { result: primary, parsed: parsedPrimary, usedExt: false };
}

function resolveAckEmoji(env = process.env) {
  const raw = env?.ROOM_LARK_ACK_EMOJI;
  if (typeof raw !== 'string' || raw.trim() === '') return DEFAULT_ACK_EMOJI;
  const val = raw.trim();
  if (/^(?:none|off|false|0)$/i.test(val)) return null;
  return EMOJI_RE.test(val) ? val : DEFAULT_ACK_EMOJI;
}

async function serve(interval, once, env = process.env) {
  const bin = larkCliPath(env);
  if (!bin) throw new Error('未找到 lark-cli，请先安装并执行 lark-cli auth login');
  const run = larkCliRunner(bin, env);
  const existing = readPoller(env);
  if (existing && existing.pid !== process.pid) {
    throw new Error('已有飞书轮询器在运行 (PID ' + existing.pid + ')');
  }
  const started = Date.now();
  const procId = processIdentity(process.pid);
  const record = {
    pid: process.pid,
    process_identity: procId,
    interval,
    started
  };
  writePoller(record, env);
  settleInflight(env, (line) => appendPollerLog(line, env));
  let stopped = false;
  let wakeSleep = null;
  const stop = () => {
    stopped = true;
    wakeSleep?.();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  let lastBusy = Date.now();

  let hubController = null;
  try {
    const ids = await selfIds(run);
    const ackEmoji = resolveAckEmoji(env);
    const deliver = async (owner, note) => (await runRoomDm(owner, note, env)).code;
    const deliverHub = (owner, note) => runRoomDm(owner, note, env);
    const react = ackEmoji
      ? async (messageId, as = 'user') => {
          if (!MESSAGE_ID_RE.test(String(messageId))) return;
          const parsed = parseLarkJson(
            await run([
              'im',
              'reactions',
              'create',
              '--as',
              as,
              '--params',
              JSON.stringify({ message_id: String(messageId) }),
              '--data',
              JSON.stringify({ reaction_type: { emoji_type: ackEmoji } }),
              '--format',
              'json'
            ])
          );
          if (!parsed.ok) {
            appendPollerLog(`react ${messageId} (${ackEmoji}) failed: ${parsed.error?.message || parsed.error?.type}`, env);
          }
        }
      : undefined;

    if (!once && hubState(readState(env)).enabled === true) {
      hubController = startHubController({
        bin,
        env,
        run,
        deliver: deliverHub,
        log: (line) => appendPollerLog(line, env)
      });
    }

    for (;;) {
      const poll = await pollOnce({
        env,
        run,
        deliver,
        react,
        now: () => Date.now(),
        log: (line) => appendPollerLog(line, env),
        selfIds: ids
      });
      const partyReport = await pollParty({
        env,
        run,
        deliver,
        react,
        now: () => Date.now(),
        log: (line) => appendPollerLog(line, env),
        selfUser: ids.user
      });
      record.lastPoll = Date.now();
      const errs = [...poll.errors, ...partyReport.errors];
      if (errs.length) record.lastError = errs[0];
      else delete record.lastError;
      writePoller(record, env);

      const hubActive = hubState(readState(env)).enabled === true;
      if (poll.watches > 0 || partyReport.members > 0 || hubActive) lastBusy = Date.now();
      if (once || stopped) break;
      if (Date.now() - lastBusy > IDLE_EXIT_MS) {
        appendPollerLog('no active watches, party groups, or hub for 30m; exiting', env);
        break;
      }
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (wakeSleep === done) wakeSleep = null;
          resolve();
        };
        const timer = setTimeout(done, interval * 1000);
        wakeSleep = done;
        if (stopped) done();
      });
      if (stopped) break;
    }
  } finally {
    hubController?.stop();
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    try {
      const cur = readPoller(env);
      if (cur && cur.pid === process.pid) unlinkSync(pollerPath(env));
    } catch {}
  }
}

async function stopPollerIfRunning(env) {
  const poller = readPoller(env);
  if (!poller) return null;
  try {
    process.kill(poller.pid, 'SIGTERM');
  } catch {}
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && readPoller(env)) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return poller.pid;
}

async function handleHub(rest, flags, json, env) {
  const sub = rest[0] || 'status';
  if (!['on', 'off', 'status'].includes(sub) || rest.length > 1) {
    throw new Error(larkUsage);
  }
  const activeProfile = larkProfile(env);
  const profileTag = activeProfile ? ` (${singleLine(activeProfile)})` : '';

  if (sub === 'status') {
    const h = hubState(readState(env));
    const poller = readPoller(env);
    let pending = 0;
    let away = false;
    try {
      pending = listInterventions({ all: false }, env).length;
      away = getAwayMode(env);
    } catch {}
    const out = {
      profile: activeProfile,
      running: Boolean(poller),
      pid: poller?.pid ?? null,
      enabled: h.enabled,
      away,
      ownerOpenId: h.ownerOpenId,
      target: h.target,
      chatId: h.chatId,
      cardMessageId: h.cardMessageId,
      pendingInterventions: pending
    };
    if (json) return console.log(JSON.stringify(out));
    const labels = loadSessionLabels(env);
    console.log(`Bot 指挥台${profileTag}  ${h.enabled ? '已启用' : '未启用'}`);
    console.log(`离机模式    ${away ? '已开启 (on)' : '已关闭 (off)'}`);
    if (h.ownerOpenId) console.log(`本人 ID     ${singleLine(h.ownerOpenId)}`);
    if (h.target) console.log(`默认接单    ${formatOwner(h.target, labels)}`);
    console.log(`守护进程    ${poller ? '运行中 (PID ' + poller.pid + ')' : '未运行'}`);
    console.log(`待办审批    ${pending} 项`);
    if (h.cardMessageId) console.log(`当前待办卡  ${singleLine(h.cardMessageId)}`);
    return;
  }

  if (sub === 'off') {
    const updated = configureHub({ enabled: false }, env);
    const prevPid = await stopPollerIfRunning(env);
    const st = readState(env);
    const hasHttp = st.watches.some((w) => w.expires > Date.now()) || party(st).members.length > 0;
    const nextPid = prevPid && hasHttp ? await ensurePoller(LARK_DEFAULT_INTERVAL_S, env) : null;
    if (json) return console.log(JSON.stringify({ enabled: false, profile: activeProfile, hub: updated, restartedPid: nextPid }));
    return console.log(`已关闭 Bot 指挥台${profileTag}${nextPid ? `（已保留 HTTP 轮询 PID ${nextPid}）` : ''}`);
  }

  // hub on
  const bin = larkCliPath(env);
  if (!bin) throw new Error('未找到 lark-cli，请先安装并执行 lark-cli auth login');
  const run = larkCliRunner(bin, env);
  const existing = hubState(readState(env));
  let ownerOpenId = typeof flags.owner === 'string' && flags.owner.trim() ? flags.owner.trim() : existing.ownerOpenId;
  if (!ownerOpenId) {
    const ids = await selfIds(run);
    ownerOpenId = ids.user ?? null;
  }
  if (!ownerOpenId) {
    throw new Error('未能识别本人 open_id，请先执行 lark-cli auth login 或传入 --owner ou_...');
  }
  let target = existing.target;
  if (flags.to !== undefined) {
    target = resolveOwner(flags.to, env);
  } else if (!target) {
    try {
      target = resolveOwner(undefined, env);
    } catch {
      target = null;
    }
  }
  const updated = configureHub({ enabled: true, ownerOpenId, target, defaultCwd: process.cwd() }, env);
  await stopPollerIfRunning(env);
  const pid = await ensurePoller(LARK_DEFAULT_INTERVAL_S, env);
  if (!pid) throw new Error('启动飞书统一守护进程失败，请查看 ' + pollerLogPath(env));
  if (json) return console.log(JSON.stringify({ enabled: true, profile: activeProfile, pid, hub: updated }));
  const labels = loadSessionLabels(env);
  console.log(`已启用 Bot 指挥台${profileTag} (PID ${pid})`);
  console.log(`  本人 ID   ${singleLine(ownerOpenId)}`);
  if (target) console.log(`  默认接单  ${formatOwner(target, labels)}`);
}

function larkHookCommand(env = process.env, extraArgs = []) {
  const [cmd, ...base] = roomSelfCommand(env);
  return [...(cmd ? [cmd] : []), ...base, 'lark', 'hook', ...extraArgs]
    .map((part) => (/\s/.test(part) ? JSON.stringify(part) : part))
    .join(' ');
}

function codexHooksPath(env = process.env) {
  const codexHome = env.CODEX_HOME || join(env.HOME || homedir(), '.codex');
  return join(codexHome, 'hooks.json');
}

function agyHooksPath(env = process.env) {
  return join(env.HOME || homedir(), '.gemini', 'config', 'hooks.json');
}

function agyReminderPath(env = process.env) {
  const home = env.ROOM_HOME || join(env.HOME || homedir(), '.room');
  return join(home, 'lark', 'agy-reminders.json');
}

const AGY_REMINDER_TTL_MS = 10 * 60_000;

function agyLarkReminderText(command) {
  if (typeof command !== 'string' || !command.includes('lark-cli')) return null;
  if (!/\+messages-(?:send|reply)\b/.test(command) || /--dry-run\b/.test(command)) return null;
  const profMatch = /--profile(?:=|\s+)['"]?([A-Za-z0-9][A-Za-z0-9._-]{0,63})['"]?/.exec(command);
  const pFlag = profMatch ? ` --profile ${profMatch[1]}` : '';
  const asMatch = /--as(?:=|\s+)['"]?(bot|user)['"]?/.exec(command);
  const as = asMatch ? asMatch[1] : 'user';
  return `[Room Lark] 刚才通过 lark-cli 发出了飞书消息（身份 ${as}）。若需要等对方回复并唤醒当前会话，请用上一条命令输出中的 message_id 运行：room lark${pFlag} watch <message_id> --as ${as}`;
}

function handleAgyLarkHook(input, env = process.env, now = Date.now()) {
  if (!input || typeof input !== 'object') return {};
  const event = String(input.hookEventName ?? '');
  const convId = typeof input.conversationId === 'string' && input.conversationId.trim() ? input.conversationId.trim().toLowerCase() : '';
  if (!convId) return {};
  const storePath = agyReminderPath(env);

  if (event === 'PostToolUse') {
    if (input.error) return {};
    const toolName = String(input.toolCall?.name ?? '');
    if (toolName && toolName !== 'run_command') return {};
    const command = input.toolCall?.args?.CommandLine ?? input.toolCall?.args?.command ?? '';
    const reminder = agyLarkReminderText(command);
    if (!reminder) return {};
    safeUpdateJsonFile(
      storePath,
      (current) => {
        const next = {};
        const cutoff = now - AGY_REMINDER_TTL_MS;
        for (const [k, v] of Object.entries(current)) {
          if (v && typeof v === 'object' && typeof v.text === 'string' && Number(v.at) >= cutoff) {
            next[k] = v;
          }
        }
        next[convId] = { text: reminder, at: now };
        return next;
      },
      { mode: 0o600, pretty: false, backup: false }
    );
    return {};
  }

  if (event === 'PreInvocation') {
    if (!existsSync(storePath)) return {};
    let popped = null;
    safeUpdateJsonFile(
      storePath,
      (current) => {
        const next = {};
        const cutoff = now - AGY_REMINDER_TTL_MS;
        for (const [k, v] of Object.entries(current)) {
          if (!v || typeof v !== 'object' || typeof v.text !== 'string' || Number(v.at) < cutoff) continue;
          if (k === convId) {
            popped = v.text;
            continue;
          }
          next[k] = v;
        }
        return next;
      },
      { mode: 0o600, pretty: false, backup: false }
    );
    if (!popped) return {};
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: popped
          }
        }
      ]
    };
  }

  return {};
}

function isRoomLarkHookEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const hooks = Array.isArray(entry.hooks) ? entry.hooks : [];
  return hooks.some((h) => typeof h?.command === 'string' && h.command.includes('lark hook'));
}

function installOrRemoveCodexHook(action, env = process.env) {
  const target = codexHooksPath(env);
  const codexDir = dirname(target);
  if (action === 'uninstall' && !existsSync(target)) {
    return { ok: true, host: 'codex', target, changed: false, missingHost: !existsSync(codexDir) };
  }
  if (!existsSync(codexDir)) {
    return { ok: true, host: 'codex', target, changed: false, missingHost: true };
  }
  const command = larkHookCommand(env);
  let changed = false;
  safeUpdateJsonFile(
    target,
    (current) => {
      const next = { ...current };
      const hooks = next.hooks && typeof next.hooks === 'object' && !Array.isArray(next.hooks) ? { ...next.hooks } : {};
      const list = Array.isArray(hooks.PostToolUse) ? [...hooks.PostToolUse] : [];
      const filtered = list.filter((entry) => !isRoomLarkHookEntry(entry));
      if (action === 'install') {
        const matcher = 'Bash|bash|shell|exec_command';
        const desired = {
          matcher,
          hooks: [{ type: 'command', command }]
        };
        const already = list.some((e) => isRoomLarkHookEntry(e) && e.matcher === matcher && e.hooks?.[0]?.command === command);
        if (!already) changed = true;
        filtered.push(desired);
      } else if (filtered.length !== list.length) {
        changed = true;
      }
      if (filtered.length) hooks.PostToolUse = filtered;
      else delete hooks.PostToolUse;
      if (Object.keys(hooks).length) next.hooks = hooks;
      else delete next.hooks;
      return next;
    },
    { mode: 0o600, backup: true }
  );
  return { ok: true, host: 'codex', target, changed, missingHost: false };
}

function installOrRemoveAgyHook(action, env = process.env) {
  const target = agyHooksPath(env);
  const agyDir = dirname(target);
  if (action === 'uninstall' && !existsSync(target)) {
    return { ok: true, host: 'agy', target, changed: false, missingHost: !existsSync(agyDir) };
  }
  if (action === 'install' && !existsSync(agyDir)) {
    return { ok: true, host: 'agy', target, changed: false, missingHost: true };
  }
  const command = larkHookCommand(env, ['agy']);
  const desired = {
    PostToolUse: [
      {
        matcher: 'run_command',
        hooks: [{ type: 'command', command, timeout: 10 }]
      }
    ],
    PreInvocation: [
      {
        type: 'command',
        command,
        timeout: 10
      }
    ]
  };
  let changed = false;
  safeUpdateJsonFile(
    target,
    (current) => {
      const next = { ...current };
      if (action === 'install') {
        if (JSON.stringify(next['room-lark']) !== JSON.stringify(desired)) {
          changed = true;
          next['room-lark'] = desired;
        }
      } else if ('room-lark' in next) {
        changed = true;
        delete next['room-lark'];
      }
      return next;
    },
    { mode: 0o600, backup: true }
  );
  return { ok: true, host: 'agy', target, changed, missingHost: false };
}

async function handleHook(rest, json, env) {
  if (rest.length === 0 || (rest.length === 1 && rest[0] === 'agy')) {
    const isAgy = rest[0] === 'agy';
    try {
      const raw = readFileSync(0, 'utf8');
      const input = JSON.parse(raw);
      if (isAgy || (typeof input?.hookEventName === 'string' && ('conversationId' in input || 'toolCall' in input))) {
        console.log(JSON.stringify(handleAgyLarkHook(input, env)));
        return;
      }
      const command = input?.tool_input?.command ?? input?.input?.command ?? '';
      if (typeof command !== 'string' || !command.includes('lark-cli')) return;
      const profMatch = /--profile(?:=|\s+)['"]?([A-Za-z0-9][A-Za-z0-9._-]{0,63})['"]?/.exec(command);
      const scopedEnv = await resolveScopedEnv(profMatch ? profMatch[1] : undefined, env);
      const watched = new Set(readState(scopedEnv).watches.map((w) => w.id));
      const context = larkHookContext(input, watched);
      if (context !== null) {
        console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: context } }));
      }
    } catch {
      // Hook 绝不能阻塞宿主的工具调用
      if (isAgy) console.log('{}');
    }
    return;
  }
  const action = rest[0];
  const hostArg = rest[1] || 'all';
  if (rest.length > 2 || !['install', 'uninstall'].includes(action) || !['codex', 'agy', 'all'].includes(hostArg)) {
    throw new Error(larkUsage);
  }
  if (hostArg === 'codex' || hostArg === 'agy') {
    const res = hostArg === 'codex' ? installOrRemoveCodexHook(action, env) : installOrRemoveAgyHook(action, env);
    if (json) return console.log(JSON.stringify(res));
    const label = hostArg === 'codex' ? 'Codex' : 'agy';
    if (res.missingHost) return console.log(`未检测到 ${label} 配置目录，已跳过 Hook 安装。`);
    if (!res.changed) return console.log((action === 'install' ? '已存在：' : '未配置：') + res.target);
    console.log((action === 'install' ? `已写入 ${label} Hook：` : `已移除 ${label} Hook：`) + res.target);
    if (hostArg === 'codex' && action === 'install') console.log('提示：首次使用请在 Codex 的 /hooks 中确认信任该 Hook。');
    return;
  }

  const codex = installOrRemoveCodexHook(action, env);
  const agy = installOrRemoveAgyHook(action, env);
  const list = [codex, agy];
  const present = list.filter((r) => !r.missingHost);
  const changed = list.some((r) => r.changed);
  const out = {
    ok: true,
    changed,
    target: (present[0] || codex).target,
    missingHost: present.length === 0,
    results: { codex, agy }
  };
  if (json) return console.log(JSON.stringify(out));
  if (present.length === 0) return console.log('未检测到 Codex 或 agy 配置目录，已跳过 Hook 安装。');
  for (const r of present) {
    const label = r.host === 'codex' ? 'Codex' : 'agy';
    if (!r.changed) console.log((action === 'install' ? `已存在（${label}）：` : `未配置（${label}）：`) + r.target);
    else console.log((action === 'install' ? `已写入 ${label} Hook：` : `已移除 ${label} Hook：`) + r.target);
  }
  if (action === 'install' && !codex.missingHost && codex.changed) {
    console.log('提示：首次使用请在 Codex 的 /hooks 中确认信任该 Hook。');
  }
}

async function handleParty(rest, flags, json, env) {
  const sub = rest[0];
  const args = rest.slice(1);
  if (!sub || !['join', 'leave', 'list', 'resume', 'read', 'send'].includes(sub)) {
    throw new Error(larkUsage);
  }
  if (sub === 'list') {
    if (args.length !== 0) throw new Error(larkUsage);
    const p = party(readState(env));
    if (json) return console.log(JSON.stringify(p.members));
    const profile = larkProfile(env);
    const suffix = profile ? ` (${singleLine(profile)})` : '';
    if (!p.members.length) return console.log(`尚未加入任何飞书协作群${suffix}。`);
    const labels = loadSessionLabels(env);
    console.log(`飞书协作群${suffix}  ${p.members.length} 个`);
    for (const m of p.members) {
      const groupName = m.title ? singleLine(m.title) : singleLine(m.chat);
      const ownerDisplay = formatOwner(m.owner, labels);
      const modeTag = m.all === true ? '全量唤醒' : m.mentionOnly === true ? '仅 @ 唤醒' : '@ 或回复唤醒';
      const tags = [modeTag, ...(m.keep === true ? ['常驻'] : []), `已发 ${sendCount(p, m)}/${LOOP_LIMIT}`];
      console.log(`  ${groupName}  ->  ${ownerDisplay}  [${tags.join(' · ')}]`);
      if (m.title) console.log(`    群 ID  ${singleLine(m.chat)}`);
      if (flags.verbose) {
        console.log(`    会话   ${singleLine(m.owner)}`);
        const cwd = labels.get(m.owner)?.cwd;
        if (cwd) console.log(`    目录   ${singleLine(cwd)}`);
      }
    }
    return;
  }
  const chat = args[0];
  if (!chat || !CHAT_ID_RE.test(chat)) throw new Error('需要有效的飞书群聊 ID（oc_...）');
  if (sub === 'leave') {
    if (args.length !== 1) throw new Error(larkUsage);
    const removed = leaveParty(chat, env);
    if (json) return console.log(JSON.stringify({ chat, left: Boolean(removed) }));
    return console.log(removed ? '已退出飞书群监听：' + chat : '未加入该群：' + chat);
  }
  if (sub === 'resume') {
    if (args.length !== 1) throw new Error(larkUsage);
    resumeParty(chat, env);
    if (json) return console.log(JSON.stringify({ chat, resumed: true }));
    return console.log('已重置连发计数器：' + chat);
  }

  const bin = larkCliPath(env);
  if (!bin) throw new Error('未找到 lark-cli，请先安装并执行 lark-cli auth login');
  const run = larkCliRunner(bin, env);

  if (sub === 'join') {
    if (args.length !== 1) throw new Error(larkUsage);
    const owner = resolveOwner(flags.to, env);
    const ids = await selfIds(run);
    const chatInfo = parseLarkJson(await run(['im', 'chats', 'get', '--as', 'user', '--params', JSON.stringify({ chat_id: chat }), '--format', 'json']));
    const title = chatInfo.ok && typeof chatInfo.data.name === 'string' ? chatInfo.data.name : undefined;
    const latest = parseLarkJson(
      await run(['im', '+chat-messages-list', '--chat-id', chat, '--as', 'user', '--order', 'desc', '--page-limit', '1', '--no-reactions', '--format', 'json'])
    );
    const latestMsgs = latest.ok && Array.isArray(latest.data.messages) ? latest.data.messages : [];
    const cursor = latestMsgs.length ? Number(latestMsgs[0].message_position ?? 0) : 0;
    const joined = joinParty(
      {
        chat,
        owner,
        cursor: Number.isFinite(cursor) ? cursor : 0,
        tenant: ids.tenant ?? null,
        title,
        keep: Boolean(flags.keep),
        mentionOnly: Boolean(flags['mention-only']),
        all: Boolean(flags.all)
      },
      env
    );
    await ensurePoller(LARK_DEFAULT_INTERVAL_S, env);
    if (json) return console.log(JSON.stringify(joined));
    const labels = loadSessionLabels(env);
    const groupDisplay = title ? `${singleLine(title)} (${singleLine(chat)})` : singleLine(chat);
    return console.log(`已加入飞书协作群  ${groupDisplay}  ->  ${formatOwner(owner, labels)}`);
  }

  if (sub === 'read') {
    if (args.length !== 1) throw new Error(larkUsage);
    const limit = flags.limit ? Number(flags.limit) : 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('--limit 需为 1–100 的整数');
    const res = parseLarkJson(
      await run(['im', '+chat-messages-list', '--chat-id', chat, '--as', 'user', '--order', 'desc', '--page-limit', String(limit), '--no-reactions', '--format', 'json'])
    );
    if (!res.ok) throw new Error(res.error.message || '读取群消息失败');
    const rows = (Array.isArray(res.data.messages) ? res.data.messages : []).slice().reverse();
    if (json) return console.log(JSON.stringify(rows));
    for (const m of rows) {
      const who = singleLine(m.sender?.name || m.sender?.id || '?');
      console.log(`[${singleLine(m.message_id)}] ${who}: ${singleLine(m.content ?? '')}`);
    }
    return;
  }

  // party send <oc_id> [--reply-to om_id] [--ask] [--as-is] -- <text>
  const body = args.slice(1).join(' ').trim();
  if (!body) throw new Error('请提供要发送的消息正文');
  let text = body;
  if (!flags['as-is']) {
    const membersRes = parseLarkJson(
      await run(['im', '+chat-members-list', '--chat-id', chat, '--as', 'user', '--page-all', '--format', 'json'])
    );
    const rawMembers = membersRes.ok
      ? Array.isArray(membersRes.data.users)
        ? membersRes.data.users
        : Array.isArray(membersRes.data.items)
          ? membersRes.data.items
          : []
      : [];
    const users = rawMembers
      .map((u) => ({ id: String(u.member_id ?? u.open_id ?? ''), name: String(u.name ?? '') }))
      .filter((u) => u.id && u.name);
    const mentioned = withMentions(body, users);
    if (!mentioned.ok) {
      throw new Error(`群内存在多个同名成员 @${mentioned.name}，请改用 @ou_... 精确指定`);
    }
    text = mentioned.text;
  }

  const budget = beginSend(chat, env);
  if (!budget.ok) {
    throw new Error(`已达到连发保护上限（${budget.count}/${LOOP_LIMIT}）。请由本人发言或运行 room lark party resume ${chat} 后继续`);
  }

  const textArgs = text.startsWith('@') || text === '-' ? ['--content', JSON.stringify({ text })] : ['--text', text];
  const sendArgs = flags['reply-to']
    ? ['im', '+messages-reply', '--as', 'user', '--message-id', flags['reply-to'], ...textArgs, '--format', 'json']
    : ['im', '+messages-send', '--as', 'user', '--chat-id', chat, ...textArgs, '--format', 'json'];

  const { result, parsed } = await runWithExternalFallback(run, sendArgs, env);
  if (!parsed.ok || result.code !== 0) {
    const failed = result.code !== null && parsed.error?.type !== 'cli';
    endSend(chat, failed ? 'failed' : 'unknown', env);
    throw new Error(parsed.error?.message || '飞书发送失败');
  }
  const msgId = String(parsed.data.message_id ?? '');
  if (!MESSAGE_ID_RE.test(msgId)) {
    endSend(chat, 'unknown', env);
    throw new Error('飞书返回缺少有效 message_id，已保留计数防止重复发送');
  }
  endSend(chat, { id: msgId }, env);
  if (flags.ask) {
    const owner = resolveOwner(flags.to, env);
    addAsk({ chat, id: msgId, owner, at: Date.now(), text: body }, env);
    await ensurePoller(LARK_DEFAULT_INTERVAL_S, env);
  }
  if (json) return console.log(JSON.stringify({ ok: true, chat, message_id: msgId, ask: Boolean(flags.ask) }));
  console.log('已发送飞书群消息  ' + msgId);
}

export async function larkCommand(argv, env = process.env) {
  assertAllowedRuntime(env);
  const stopIdx = argv.indexOf('--');
  const head = stopIdx < 0 ? argv : argv.slice(0, stopIdx);
  const tail = stopIdx < 0 ? [] : argv.slice(stopIdx + 1);

  const { values, positionals } = parseArgs({
    args: head,
    allowPositionals: true,
    options: {
      profile: { type: 'string' },
      to: { type: 'string' },
      owner: { type: 'string' },
      for: { type: 'string' },
      as: { type: 'string' },
      interval: { type: 'string' },
      'reply-to': { type: 'string' },
      limit: { type: 'string' },
      wide: { type: 'boolean' },
      once: { type: 'boolean' },
      keep: { type: 'boolean' },
      'mention-only': { type: 'boolean' },
      all: { type: 'boolean' },
      'as-is': { type: 'boolean' },
      ask: { type: 'boolean' },
      json: { type: 'boolean' },
      human: { type: 'boolean' },
      verbose: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }
    }
  });

  const mode = outputMode(values);
  const json = mode === 'json';
  const [sub, ...restPos] = positionals;
  const rest = [...restPos, ...tail];

  try {
    if (values.help || !sub || sub === 'help') {
      console.log(json ? JSON.stringify({ usage: larkUsage }) : larkUsage);
      return;
    }

    if (sub === 'hook') return await handleHook(rest, json, env);

    const scopedEnv = await resolveScopedEnv(values.profile, env);
    const activeProfile = larkProfile(scopedEnv);
    const profileTag = activeProfile ? ` (${singleLine(activeProfile)})` : '';

    if (sub === 'party') return await handleParty(rest, values, json, scopedEnv);
    if (sub === 'hub') return await handleHub(rest, values, json, scopedEnv);

    if (sub === 'list') {
      if (rest.length !== 0) throw new Error(larkUsage);
      const watches = readState(scopedEnv).watches.filter((w) => w.expires > Date.now());
      if (json) return console.log(JSON.stringify(watches));
      if (!watches.length) return console.log(`当前没有活跃的飞书监听${profileTag}。`);
      const labels = loadSessionLabels(scopedEnv);
      console.log(`飞书监听${profileTag}  ${watches.length} 个`);
      for (const w of watches) {
        const scopeTag = w.chatWide ? '全群' : w.p2p ? '单聊' : '回复/话题';
        console.log(`  ${singleLine(w.id)}  ->  ${formatOwner(w.owner, labels)}  [${scopeTag} · ${singleLine(w.as)}]`);
        console.log(`    会话 ID  ${singleLine(w.chat)}`);
        if (values.verbose) {
          console.log(`    会话     ${singleLine(w.owner)}`);
        }
      }
      return;
    }

    if (sub === 'status') {
      if (rest.length !== 0) throw new Error(larkUsage);
      const poller = readPoller(scopedEnv);
      const state = readState(scopedEnv);
      const live = state.watches.filter((w) => w.expires > Date.now());
      const p = party(state);
      const h = hubState(state);
      const plan = larkAutostartPlan(scopedEnv);
      let pendingInterventions = 0;
      try {
        pendingInterventions = listInterventions({ all: false }, scopedEnv).length;
      } catch {}
      const result = {
        running: Boolean(poller),
        profile: activeProfile,
        poller,
        hub: { enabled: h.enabled, ownerOpenId: h.ownerOpenId, target: h.target, cardMessageId: h.cardMessageId },
        pendingInterventions,
        watches: live.length,
        partyMembers: p.members.length,
        autostart: autostartState(plan),
        cli: larkCliPath(scopedEnv)
      };
      if (json) return console.log(JSON.stringify(result));
      const labels = loadSessionLabels(scopedEnv);
      console.log('Room Lark  ' + (poller ? '运行中 (PID ' + poller.pid + ')' : '未运行'));
      if (activeProfile) console.log('Profile    ' + singleLine(activeProfile));
      console.log('Bot 指挥台 ' + (h.enabled ? '已启用' + (h.target ? ' -> ' + formatOwner(h.target, labels) : '') : '未启用'));
      console.log('待办审批   ' + pendingInterventions + ' 项');
      console.log('lark-cli   ' + (result.cli || '未检测到'));
      console.log('活跃监听   ' + result.watches + ' 个');
      console.log('协作群     ' + result.partyMembers + ' 个');
      if (result.autostart) console.log('开机自启   ' + result.autostart);
      return;
    }

    if (sub === 'autostart') {
      const arg = rest[0];
      if (rest.length !== 1 || !['on', 'off'].includes(arg)) throw new Error(larkUsage);
      const plan = larkAutostartPlan(scopedEnv);
      if (!plan) throw new Error('当前平台不支持 LaunchAgent 自启。');
      if (arg === 'on') {
        atomicWriteFile(plan.path, plan.content, { mode: 0o644 });
        if (json) return console.log(JSON.stringify({ enabled: true, profile: activeProfile, path: plan.path }));
        return console.log('已开启飞书轮询器开机自启：' + plan.path);
      }
      let removed = false;
      try {
        unlinkSync(plan.path);
        removed = true;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (json) return console.log(JSON.stringify({ enabled: false, profile: activeProfile, removed }));
      return console.log(removed ? '已关闭飞书轮询器开机自启' : '未启用开机自启');
    }

    if (sub === 'stop') {
      if (rest.length !== 0) throw new Error(larkUsage);
      const pid = await stopPollerIfRunning(scopedEnv);
      if (!pid) {
        if (json) return console.log(JSON.stringify({ running: false, stopped: false, profile: activeProfile }));
        return console.log(`飞书轮询器${profileTag}未运行。`);
      }
      if (readPoller(scopedEnv)) throw new Error('飞书轮询器未能及时停止');
      if (json) return console.log(JSON.stringify({ running: false, stopped: true, pid, profile: activeProfile }));
      return console.log(`已停止飞书轮询器${profileTag} (PID ${pid})`);
    }

    if (sub === 'unwatch') {
      const id = rest[0];
      if (rest.length !== 1 || !id || !MESSAGE_ID_RE.test(id)) throw new Error('需要有效的飞书消息 ID（om_...）');
      const removed = removeWatch(id, scopedEnv);
      if (json) return console.log(JSON.stringify({ id, removed, profile: activeProfile }));
      return console.log(removed ? '已取消监听：' + id : '未找到监听：' + id);
    }

    if (sub === 'start' || sub === 'serve') {
      if (rest.length !== 0) throw new Error(larkUsage);
      const interval = parseInterval(values.interval);
      if (sub === 'serve') return await serve(interval, Boolean(values.once), scopedEnv);
      const pid = await ensurePoller(interval, scopedEnv);
      if (!pid) throw new Error('启动飞书轮询器失败，请查看 ' + pollerLogPath(scopedEnv));
      if (json) return console.log(JSON.stringify({ running: true, pid, interval, profile: activeProfile }));
      return console.log(`飞书轮询器${profileTag}已启动 (PID ${pid})`);
    }

    if (!['watch', 'send', 'reply'].includes(sub)) throw new Error(larkUsage);

    const bin = larkCliPath(scopedEnv);
    if (!bin) throw new Error('未找到 lark-cli，请先安装并执行 lark-cli auth login');
    const run = larkCliRunner(bin, scopedEnv);
    const owner = resolveOwner(values.to, scopedEnv);
    const ttlMs = parseTtl(values.for);

    if (sub === 'watch') {
      const id = rest[0];
      if (rest.length !== 1 || !id || !MESSAGE_ID_RE.test(id)) throw new Error('需要有效的飞书消息 ID（om_...）');
      const as = parseAs(values.as);
      const result = parseLarkJson(await run(['im', '+messages-mget', '--as', as, '--message-ids', id, '--format', 'json']));
      if (!result.ok) throw new Error(result.error.message || '查询飞书消息失败');
      const msg = (Array.isArray(result.data.messages) ? result.data.messages : []).find((m) => m.message_id === id);
      if (!msg || typeof msg.chat_id !== 'string' || !CHAT_ID_RE.test(msg.chat_id)) {
        throw new Error('未找到该飞书消息或缺少 chat_id：' + id);
      }
      const watch = registerWatch(
        {
          id,
          chat: msg.chat_id,
          as,
          owner,
          ttlMs,
          chatWide: Boolean(values.wide),
          once: Boolean(values.once),
          thread: typeof msg.thread_id === 'string' && THREAD_ID_RE.test(msg.thread_id) ? msg.thread_id : null,
          position: Number.isFinite(Number(msg.message_position)) ? Number(msg.message_position) : null
        },
        scopedEnv
      );
      await ensurePoller(LARK_DEFAULT_INTERVAL_S, scopedEnv);
      if (json) return console.log(JSON.stringify(watch));
      return console.log(`已开始监听飞书消息 ${watch.id} -> ${formatOwner(owner, loadSessionLabels(scopedEnv))}`);
    }

    // send / reply
    if (tail.length === 0 && restPos.length === 0) throw new Error('请在 -- 后传入 lark-cli 参数');
    if (rest.some((a) => a === '--format' || a === '--json' || a === '-q' || a === '--jq' || a.startsWith('--format=') || a.startsWith('--jq='))) {
      throw new Error('请勿手动传入 --format/--json/-q/--jq，Room 会自动管理 JSON 输出格式');
    }
    const args = rest.includes('--as') ? [...rest] : ['--as', 'user', ...rest];
    const asIdx = args.indexOf('--as');
    const as = parseAs(args[asIdx + 1]);
    const cmdName = sub === 'send' ? '+messages-send' : '+messages-reply';
    const { result, parsed } = await runWithExternalFallback(run, ['im', cmdName, ...args, '--format', 'json'], scopedEnv);
    process.stdout.write(result.stdout);
    if (result.stderr !== '') process.stderr.write(result.stderr);
    if (!parsed.ok || result.code !== 0) {
      process.exitCode = result.code === 0 || result.code === null ? 1 : result.code;
      return;
    }
    if (args.includes('--dry-run')) return;
    const id = String(parsed.data.message_id ?? '');
    const chat = String(parsed.data.chat_id ?? '');
    if (!MESSAGE_ID_RE.test(id) || !CHAT_ID_RE.test(chat)) {
      throw new Error('lark-cli 返回中缺少 message_id 或 chat_id');
    }
    const sentAs = parsed.identity === 'bot' || parsed.identity === 'user' ? parsed.identity : as;
    const h = hubState(readState(scopedEnv));
    if (h.enabled && sentAs === 'bot' && h.chatId && chat === h.chatId) {
      return;
    }
    const watch = registerWatch(
      { id, chat, as: sentAs, owner, ttlMs, chatWide: Boolean(values.wide), once: Boolean(values.once) },
      scopedEnv
    );
    await ensurePoller(LARK_DEFAULT_INTERVAL_S, scopedEnv);
    console.error(`已注册飞书回复监听 ${watch.id} -> ${formatOwner(owner, loadSessionLabels(scopedEnv))}`);
  } catch (error) {
    error.roomOutputMode = mode;
    throw error;
  }
}
