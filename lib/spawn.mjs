import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { extractAntigravityTranscriptReply } from './agy-transcript.mjs';
import {
  codexActiveTurnId,
  extractCodexRolloutReply,
  findCodexRolloutPath,
  listCodexRolloutFiles,
  readCodexRolloutCwd
} from './codex-rollout.mjs';
import { neutralizeWakeBody } from './delivery.mjs';
import { listLiveHostWindows } from './host-registry.mjs';
import {
  assertAllowedHost,
  assertAllowedRuntime,
  currentSession,
  DESKTOP_CODEX_CLI,
  isStandaloneRuntime,
  resolveHostBinary,
  stripHostSessionEnv
} from './identity.mjs';
import { Room } from './room.mjs';
import { outputMode, singleLine } from './terminal-output.mjs';

export const SPAWN_RUN_COMMAND = '_spawn-run';
export const SPAWN_HOSTS = Object.freeze(['agy', 'codex']);
export const SPAWN_LAUNCHERS = Object.freeze(['iterm', 'terminal', 'tmux', 'rex', 'headless']);

const ID_RE = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const roomCliEntry = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));
const POLL_INTERVAL_MS = 1000;
const AGY_SETTLE_MS = 1500;
const STALE_SPAWN_MS = 7 * 86_400_000;

export const spawnUsage = [
  '用法  room spawn <目录> [选项] -- <任务正文>',
  '',
  '  --host agy|codex                 目标宿主（默认 agy）',
  '  --via iterm|terminal|tmux|rex|headless  终端载体（默认优先 iTerm2 新标签，不抢焦点）',
  '  --title <标题>                   终端标签名称（默认使用目录名）',
  '  --resume <会话UUID>              在原生终端里恢复已有会话并继续执行',
  '  --model <模型>                   覆盖本次会话模型',
  '  --focus                          打开终端后切到前台（默认不抢焦点）',
  '  --no-report                      不向发起会话发送回合结束/退出通知',
  '  --json | --human                 输出格式',
  '',
  '管理命令',
  '  room spawned [--all] [--json | --human]  查看已拉起的原生会话状态',
  '  room unwatch <spawn-id|会话地址>          停止某会话的回合结束通知'
].join('\n');

export function normalizeSpawnHost(raw) {
  const s = String(raw ?? 'agy').trim().toLowerCase();
  assertAllowedHost(s);
  if (s === 'agy' || s === 'antigravity') return 'agy';
  if (s === 'codex') return 'codex';
  throw new Error('Unsupported spawn host. Choose agy or codex.');
}

export function roomHomeDir(env = process.env) {
  return env?.ROOM_HOME || join(env?.HOME || homedir(), '.room');
}

export function spawnDir(home = roomHomeDir()) {
  return join(home, 'spawn');
}

const jobPath = (id, home) => join(spawnDir(home), `${id}.job.json`);
const runPath = (id, home) => join(spawnDir(home), `${id}.run.json`);
const statePath = (id, home) => join(spawnDir(home), `${id}.state.json`);
const mutePath = (id, home) => join(spawnDir(home), `${id}.mute`);
export const spawnLogPath = (id, home) => join(spawnDir(home), `${id}.log`);

export const spawnMarker = (id) => `[room-spawn ${id}]`;

function writePrivateJson(path, value) {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, path);
}

export function cleanTitle(text) {
  const flat = [...String(text ?? '').replace(/[\p{Cc}\s]+/gu, ' ').trim()].slice(0, 60).join('').trim();
  return flat || null;
}

export function spawnLabel(dir, id, title = null) {
  const cleaned = cleanTitle(title);
  if (cleaned) return cleaned;
  const base = basename(dir).replace(/[^A-Za-z0-9._\u4e00-\u9fff-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) || 'session';
  return `${base}-${id.slice(0, 4)}`;
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function onPath(bin, env = process.env) {
  for (const dir of (env?.PATH || '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, bin);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return true;
    } catch {}
  }
  return false;
}

function defaultRexUp() {
  try {
    return spawnSync('rex', ['--autostart=false', 'ls'], { stdio: 'ignore', timeout: 1500 }).status === 0;
  } catch {
    return false;
  }
}

export function pickLauncher(via, opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const has = opts.has || ((bin) => onPath(bin, env));
  const rexUp = opts.rexUp || defaultRexUp;
  const itermPath = opts.itermPath || env?.ROOM_ITERM_APP || '/Applications/iTerm.app';
  const hasIterm = opts.hasIterm ? opts.hasIterm() : platform === 'darwin' && existsSync(itermPath);

  const available = (launcher) => {
    switch (launcher) {
      case 'iterm':
        return platform === 'darwin' && hasIterm;
      case 'terminal':
        return platform === 'darwin';
      case 'tmux':
        return has('tmux');
      case 'rex':
        return has('rex') && rexUp();
      case 'headless':
        return true;
      default:
        return false;
    }
  };

  const requested = via ?? (env?.ROOM_SPAWN_VIA?.trim() || undefined);
  if (requested !== undefined) {
    const key = String(requested).trim().toLowerCase();
    if (!SPAWN_LAUNCHERS.includes(key)) return { ok: false, reason: 'bad', detail: `Unsupported launcher: ${requested}` };
    return available(key)
      ? { ok: true, launcher: key }
      : { ok: false, reason: 'unavailable', detail: `Launcher ${key} is unavailable on this machine.` };
  }

  if (env?.TMUX && has('tmux')) return { ok: true, launcher: 'tmux' };
  if (available('iterm')) return { ok: true, launcher: 'iterm' };
  if (available('rex')) return { ok: true, launcher: 'rex' };
  if (available('terminal')) return { ok: true, launcher: 'terminal' };
  if (available('tmux')) return { ok: true, launcher: 'tmux' };
  return { ok: true, launcher: 'headless' };
}

export function roomSelfCommand(env = process.env) {
  if (isStandaloneRuntime(env)) return [process.execPath];
  return [process.execPath, roomCliEntry];
}

const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const appleString = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

export function buildItermAppleScript(shellCommand, { title = 'Room', focus = false } = {}) {
  const safeCmd = appleString(shellCommand);
  const safeTitle = appleString(cleanTitle(title) || 'Room');
  const lines = [
    'tell application "iTerm"',
    '  if (count of windows) > 0 then',
    '    set w to current window',
    '    set prevTab to current tab of w',
    '    tell w',
    '      set newTab to (create tab with default profile)',
    '    end tell',
    '    tell current session of newTab',
    `      set name to ${safeTitle}`,
    `      write text ${safeCmd}`,
    '    end tell',
    ...(focus ? [] : ['    try', '      select prevTab', '    end try']),
    '  else',
    '    set w to (create window with default profile)',
    '    tell current session of w',
    `      set name to ${safeTitle}`,
    `      write text ${safeCmd}`,
    '    end tell',
    '  end if',
    ...(focus ? ['  activate'] : []),
    'end tell'
  ];
  return lines.join('\n');
}

export function buildTerminalAppleScript(shellCommand, { focus = false } = {}) {
  const safeCmd = appleString(shellCommand);
  const lines = [
    'tell application "Terminal"',
    `  do script ${safeCmd}`,
    ...(focus ? ['  activate'] : []),
    'end tell'
  ];
  return lines.join('\n');
}

export function launchCommand(launcher, selfCmd, jobId, dir, label, home, opts = {}) {
  const runArgs = [...selfCmd, SPAWN_RUN_COMMAND, jobId, home];
  const shellCmd = runArgs.map(shq).join(' ');
  const insideTmux = Boolean(opts.insideTmux);
  const title = opts.title || label;
  const focus = Boolean(opts.focus);

  switch (launcher) {
    case 'iterm':
      return { cmd: 'osascript', args: ['-e', buildItermAppleScript(shellCmd, { title, focus })] };
    case 'terminal':
      return { cmd: 'osascript', args: ['-e', buildTerminalAppleScript(shellCmd, { focus })] };
    case 'tmux':
      return insideTmux
        ? { cmd: 'tmux', args: ['new-window', ...(focus ? [] : ['-d']), '-P', '-F', '#{pane_id}', '-c', dir, '-n', title, ...runArgs] }
        : { cmd: 'tmux', args: ['new-session', '-d', '-P', '-F', '#{pane_id}', '-s', label.replace(/[.:]/g, '-'), '-n', title, '-c', dir, ...runArgs] };
    case 'rex':
      return { cmd: 'rex', args: ['run', `--focus=${focus ? 'true' : 'false'}`, '--json', '--cwd', dir, '--label', title, '--', ...runArgs] };
    case 'headless':
      return null;
    default:
      throw new Error(`Unsupported launcher: ${launcher}`);
  }
}

export function buildHostArgv(job, env = process.env) {
  const headless = job.launcher === 'headless';
  const extra = Array.isArray(job.extraArgs) ? job.extraArgs.filter((a) => typeof a === 'string' && a.length > 0) : [];
  if (job.host === 'agy') {
    const bin = resolveHostBinary('agy', { override: env?.ROOM_AGY_BIN || undefined, returnRealpath: true, env }) || 'agy';
    if (headless) {
      const args = ['-p', job.prompt, '--output-format', 'json'];
      if (job.resumeId) args.push('--conversation', job.resumeId);
      if (job.model) args.push('--model', job.model);
      if (extra.length) args.push(...extra);
      return { bin, args };
    }
    const args = [...extra];
    if (job.model) args.push('--model', job.model);
    if (job.resumeId) args.push('-r', job.resumeId);
    args.push('-i', job.prompt);
    return { bin, args };
  }

  const bin = resolveHostBinary('codex', {
    override: env?.ROOM_CODEX_BIN || undefined,
    extraPaths: [DESKTOP_CODEX_CLI],
    env
  }) || 'codex';
  if (headless) {
    const args = ['exec'];
    if (job.resumeId) args.push('resume');
    if (extra.length) args.push(...extra);
    if (job.model) args.push('-m', job.model);
    args.push('--json', '--skip-git-repo-check');
    if (job.resumeId) args.push(job.resumeId);
    args.push(job.prompt);
    return { bin, args };
  }

  if (job.resumeId) {
    const args = ['resume', ...extra];
    if (job.model) args.push('-m', job.model);
    args.push('--', job.resumeId, job.prompt);
    return { bin, args };
  }
  const args = [...extra];
  if (job.model) args.push('-m', job.model);
  args.push('--', job.prompt);
  return { bin, args };
}

export function createSpawnJob(input, home = roomHomeDir()) {
  const host = normalizeSpawnHost(input.host);
  const id = randomUUID();
  const resumeId = typeof input.resumeId === 'string' && ID_RE.test(input.resumeId.trim()) ? input.resumeId.trim().toLowerCase() : null;
  const needMarker = !resumeId && !input.larkDemandId && !String(input.prompt || '').includes(spawnMarker(id));
  const prompt = needMarker && host === 'codex'
    ? `${input.prompt}\n\n${spawnMarker(id)}`
    : String(input.prompt || '');
  const extraArgs = Array.isArray(input.extraArgs)
    ? input.extraArgs.filter((a) => typeof a === 'string' && a.length > 0)
    : [];
  const job = {
    v: 1,
    id,
    dir: resolve(input.dir),
    host,
    prompt,
    resumeId,
    model: typeof input.model === 'string' && input.model.trim() ? input.model.trim() : null,
    extraArgs,
    title: cleanTitle(input.title) || null,
    launcher: input.launcher,
    focus: Boolean(input.focus),
    spawner: input.spawner ?? null,
    larkDemandId: typeof input.larkDemandId === 'string' && input.larkDemandId.trim() ? input.larkDemandId.trim() : null,
    created: Date.now(),
    roomHome: resolve(home)
  };
  mkdirSync(spawnDir(job.roomHome), { recursive: true, mode: 0o700 });
  writePrivateJson(jobPath(id, job.roomHome), job);
  return job;
}

export function dropSpawnJob(id, home = roomHomeDir()) {
  try {
    unlinkSync(jobPath(id, home));
  } catch {}
}

export function claimSpawnJob(id, home = roomHomeDir()) {
  if (!ID_RE.test(id)) return null;
  try {
    renameSync(jobPath(id, home), runPath(id, home));
  } catch {
    return null;
  }
  return loadClaimedJob(id, home);
}

export function loadClaimedJob(id, home = roomHomeDir()) {
  if (!ID_RE.test(id)) return null;
  try {
    const p = runPath(id, home);
    const st = lstatSync(p);
    if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid()) return null;
    const job = JSON.parse(readFileSync(p, 'utf8'));
    if (!job || job.v !== 1 || job.id !== id || !SPAWN_HOSTS.includes(job.host)) return null;
    return job;
  } catch {
    return null;
  }
}

export function saveSpawnState(state, home = roomHomeDir()) {
  mkdirSync(spawnDir(home), { recursive: true, mode: 0o700 });
  writePrivateJson(statePath(state.id, home), state);
}

export function loadSpawnState(id, home = roomHomeDir()) {
  if (!ID_RE.test(id)) return null;
  try {
    const p = statePath(id, home);
    const st = lstatSync(p);
    if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid()) return null;
    const val = JSON.parse(readFileSync(p, 'utf8'));
    return val && val.id === id ? val : null;
  } catch {
    return null;
  }
}

export function isSpawnMuted(id, home = roomHomeDir()) {
  return existsSync(mutePath(id, home));
}

export function muteSpawn(id, home = roomHomeDir()) {
  mkdirSync(spawnDir(home), { recursive: true, mode: 0o700 });
  writeFileSync(mutePath(id, home), '', { mode: 0o600 });
}

export function pruneSpawnFiles(home = roomHomeDir(), now = Date.now()) {
  let files;
  try {
    files = readdirSync(spawnDir(home));
  } catch {
    return;
  }
  for (const file of files) {
    const full = join(spawnDir(home), file);
    try {
      if (now - statSync(full).mtimeMs < STALE_SPAWN_MS) continue;
      const id = file.slice(0, 36);
      const st = loadSpawnState(id, home);
      if (st && (pidAlive(st.wrapperPid) || pidAlive(st.childPid))) continue;
      unlinkSync(full);
    } catch {}
  }
}

export function listSpawns(home = roomHomeDir()) {
  let files;
  try {
    files = readdirSync(spawnDir(home));
  } catch {
    return [];
  }
  const out = [];
  for (const file of files) {
    if (!file.endsWith('.state.json')) continue;
    const id = file.slice(0, 36);
    const state = loadSpawnState(id, home);
    const job = state ? loadClaimedJob(id, home) : null;
    if (state && job) out.push({ job, state });
  }
  out.sort((a, b) => (b.state.started || 0) - (a.state.started || 0));
  return out;
}

export function openTerminal(cmd, launcher) {
  const r = spawnSync(cmd.cmd, cmd.args, { encoding: 'utf8', timeout: 15_000 });
  if (r.error) return { ok: false, detail: r.error.message };
  if (r.status !== 0) return { ok: false, detail: singleLine(r.stderr || r.stdout || `exit ${r.status}`).slice(0, 300) };
  if (launcher === 'tmux') return { ok: true, opened: (r.stdout || '').trim() || null };
  if (launcher === 'rex') {
    try {
      const parsed = JSON.parse(r.stdout || '{}');
      return { ok: true, opened: parsed?.block_ids?.[0] || null };
    } catch {
      return { ok: true, opened: null };
    }
  }
  return { ok: true, opened: null };
}

export async function waitForSpawnState(id, timeoutMs, home = roomHomeDir(), until = () => true) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = loadSpawnState(id, home);
    if (state && until(state)) return state;
    if (Date.now() >= deadline) return state;
    await new Promise((r) => setTimeout(r, 150));
  }
}

function readFileHeadUtf8(path, maxBytes) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const buf = Buffer.allocUnsafe(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, Math.max(0, n)).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function agyBrainDir(env = process.env) {
  const cliHome = env?.ANTIGRAVITY_CLI_HOME || join(env?.HOME || homedir(), '.gemini', 'antigravity-cli');
  return join(cliHome, 'brain');
}

function listAgyBrainIds(env = process.env) {
  try {
    return readdirSync(agyBrainDir(env)).filter((name) => ID_RE.test(name)).map((n) => n.toLowerCase());
  } catch {
    return [];
  }
}

async function detectNewAgyConversationId(childPid, knownIds, marker, env) {
  try {
    const live = await listLiveHostWindows('agy', { env });
    const byPid = live.find((w) => w.pid === childPid);
    if (byPid) return byPid.conversationId;
    const freshLive = live.filter((w) => !knownIds.has(w.conversationId));
    if (freshLive.length === 1) return freshLive[0].conversationId;
  } catch {}

  const brain = agyBrainDir(env);
  const currentIds = listAgyBrainIds(env).filter((id) => !knownIds.has(id));
  if (!currentIds.length) return null;
  if (marker) {
    const matched = currentIds.filter((id) => {
      const p = join(brain, id, '.system_generated', 'logs', 'transcript.jsonl');
      return readFileHeadUtf8(p, 128 * 1024).includes(marker);
    });
    if (matched.length === 1) return matched[0];
  }
  return currentIds.length === 1 ? currentIds[0] : null;
}

function detectNewCodexThreadId(dir, knownIds, marker, env) {
  const files = listCodexRolloutFiles(env).filter((f) => !knownIds.has(f.threadId));
  if (!files.length) return null;
  const resolvedDir = resolve(dir);
  const candidates = files.filter((f) => {
    const cwd = readCodexRolloutCwd(f.path, f.threadId);
    if (cwd && resolve(cwd) !== resolvedDir) return false;
    if (!marker) return true;
    return readFileHeadUtf8(f.path, 512 * 1024).includes(marker);
  });
  return candidates.length === 1 ? candidates[0].threadId : null;
}

function registerSpawnedPeerInRoom(address, dir, pid, status, home) {
  let room;
  try {
    room = new Room(null, home);
    const db = room.catalog.db;
    db.prepare('INSERT OR IGNORE INTO peers(address) VALUES(?)').run(address);
    db.prepare('INSERT OR IGNORE INTO room_enrolled_sessions(address) VALUES(?)').run(address);
    db.prepare('DELETE FROM room_offline_reservations WHERE address=?').run(address);
    db.prepare('INSERT OR REPLACE INTO room_activity(address,status,observed_at,cwd,pid) VALUES(?,?,?,?,?)')
      .run(address, status, Date.now(), dir, pid ?? null);
  } catch {
  } finally {
    room?.close();
  }
}

async function notifySpawner(job, state, kind, detail, reply) {
  if (!job.spawner || isSpawnMuted(job.id, job.roomHome)) return;
  let room;
  try {
    room = new Room('human:spawn', job.roomHome);
    const targetLabel = state.address || `${job.host}(${job.id.slice(0, 8)})`;
    const lines = [`[Room spawn ${kind}] ${targetLabel} (${job.dir})`];
    if (detail) lines.push(singleLine(detail));
    if (reply && reply.trim()) {
      const snippet = neutralizeWakeBody(reply.trim().slice(0, 1800));
      lines.push('', snippet);
    }
    const res = await room.dm(job.spawner, lines.join('\n'), `spawn:${job.id}:${kind}:${state.rounds || 0}`);
    state.noticeExit = res?.delivery === 'unavailable' ? 2 : res?.delivery === 'unknown' ? 3 : 0;
    saveSpawnState(state, job.roomHome);
  } catch {
  } finally {
    room?.close();
  }
}

function parseHeadlessOutput(host, logText) {
  const trimmed = String(logText || '').trim();
  if (!trimmed) return { sessionId: null, reply: null };
  if (host === 'agy') {
    for (const candidate of [trimmed, ...trimmed.split('\n').reverse()]) {
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && typeof parsed.status === 'string') {
          const sessionId = ID_RE.test(parsed.conversation_id || '') ? parsed.conversation_id.toLowerCase() : null;
          const reply = typeof parsed.response === 'string' && parsed.response.trim() ? parsed.response.trim() : null;
          return { sessionId, reply };
        }
      } catch {}
    }
    return { sessionId: null, reply: null };
  }
  let sessionId = null;
  let reply = null;
  for (const line of trimmed.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const ev = JSON.parse(line);
      if (ev.type === 'thread.started' && ID_RE.test(ev.thread_id || '')) sessionId = ev.thread_id.toLowerCase();
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string' && ev.item.text.trim()) {
        reply = ev.item.text.trim();
      }
      if (ev.type === 'event_msg' && ev.payload?.type === 'task_complete' && typeof ev.payload.last_agent_message === 'string' && ev.payload.last_agent_message.trim()) {
        reply = ev.payload.last_agent_message.trim();
      }
    } catch {}
  }
  return { sessionId, reply };
}

export async function runSpawnRun(id, homeArg, baseEnv = process.env, deps = {}) {
  const home = homeArg && isAbsolute(homeArg) ? homeArg : roomHomeDir(baseEnv);
  const job = claimSpawnJob(id, home);
  if (!job) {
    console.error('Room spawn job was already claimed or does not exist.');
    return 2;
  }

  const childEnv = stripHostSessionEnv(baseEnv, { ROOM_HOME: job.roomHome });
  delete childEnv.BUN_BE_BUN;
  delete childEnv.ROOM_STANDALONE;
  delete childEnv.ROOM_LARK_PROFILE;

  const headless = job.launcher === 'headless';
  const knownAgy = job.host === 'agy' && !job.resumeId ? new Set(listAgyBrainIds(childEnv)) : new Set();
  const knownCodex = job.host === 'codex' && !job.resumeId ? new Set(listCodexRolloutFiles(childEnv).map((f) => f.threadId)) : new Set();
  const initialSessionId = job.resumeId || null;
  const initialAddress = initialSessionId
    ? `${job.host === 'agy' ? 'antigravity' : 'codex'}:${initialSessionId}`
    : null;

  const state = {
    id: job.id,
    wrapperPid: process.pid,
    childPid: null,
    host: job.host,
    dir: job.dir,
    launcher: job.launcher,
    title: job.title,
    sessionId: job.host === 'agy' ? initialSessionId : null,
    threadId: job.host === 'codex' ? initialSessionId : null,
    address: initialAddress,
    status: 'starting',
    rounds: 0,
    lastReply: null,
    error: null,
    exited: false,
    exitCode: null,
    started: Date.now(),
    turnAt: null,
    larkDemandId: job.larkDemandId || null,
    ...(headless ? { log: spawnLogPath(job.id, job.roomHome) } : {})
  };
  saveSpawnState(state, job.roomHome);

  const { bin, args } = deps.buildHostArgv ? deps.buildHostArgv(job, childEnv) : buildHostArgv(job, childEnv);
  let logFd = null;
  if (headless) {
    logFd = openSync(state.log, 'a', 0o600);
  }

  const ignoreSig = () => {};
  process.on('SIGINT', ignoreSig);
  process.on('SIGHUP', ignoreSig);
  let forwardTerm = null;

  const child = spawn(bin, args, {
    cwd: job.dir,
    env: childEnv,
    stdio: headless ? ['ignore', logFd, logFd] : 'inherit'
  });

  const spawnErr = await new Promise((resolveStart) => {
    child.once('spawn', () => resolveStart(null));
    child.once('error', (err) => resolveStart(err));
  });
  if (logFd !== null) {
    try {
      closeSync(logFd);
    } catch {}
  }
  if (spawnErr) {
    state.status = 'failed';
    state.error = spawnErr.message;
    state.exited = true;
    state.exitCode = 1;
    state.turnAt = Date.now();
    saveSpawnState(state, job.roomHome);
    console.error('Room spawn failed:', singleLine(spawnErr.message));
    await notifySpawner(job, state, 'failed', spawnErr.message, null);
    process.off('SIGINT', ignoreSig);
    process.off('SIGHUP', ignoreSig);
    return 1;
  }

  state.childPid = child.pid;
  state.status = 'working';
  saveSpawnState(state, job.roomHome);
  if (state.address) {
    registerSpawnedPeerInRoom(state.address, job.dir, child.pid, 'busy', job.roomHome);
  }

  forwardTerm = () => {
    try {
      child.kill('SIGTERM');
    } catch {}
  };
  process.on('SIGTERM', forwardTerm);

  const marker = job.larkDemandId || (job.host === 'codex' && !job.resumeId ? spawnMarker(job.id) : job.prompt.slice(0, 80));
  let exited = false;
  let exitCode = null;
  const exitPromise = new Promise((resolveExit) => {
    child.once('exit', (code) => {
      exited = true;
      exitCode = code;
      resolveExit();
    });
  });

  let lastReportedReply = null;
  let agyCandidateReply = null;
  let agyCandidateSince = 0;

  const inspectProgress = async () => {
    if (job.host === 'agy') {
      if (!state.sessionId) {
        const found = await detectNewAgyConversationId(child.pid, knownAgy, marker, childEnv);
        if (found) {
          state.sessionId = found;
          state.address = 'antigravity:' + found;
          registerSpawnedPeerInRoom(state.address, job.dir, child.pid, 'busy', job.roomHome);
          saveSpawnState(state, job.roomHome);
        }
      }
      if (state.sessionId) {
        const anchor = job.larkDemandId && job.prompt.includes(job.larkDemandId) ? job.larkDemandId : null;
        const extracted = extractAntigravityTranscriptReply(state.sessionId, anchor, childEnv);
        if (extracted?.text && extracted.text !== lastReportedReply) {
          if (exited || (agyCandidateReply === extracted.text && Date.now() - agyCandidateSince >= AGY_SETTLE_MS)) {
            lastReportedReply = extracted.text;
            state.rounds = (state.rounds || 0) + 1;
            state.lastReply = extracted.text;
            state.status = 'idle';
            state.turnAt = extracted.completedAt || Date.now();
            registerSpawnedPeerInRoom(state.address, job.dir, child.pid, 'idle', job.roomHome);
            saveSpawnState(state, job.roomHome);
            await notifySpawner(job, state, 'idle', `第 ${state.rounds} 轮已完成`, extracted.text);
          } else if (agyCandidateReply !== extracted.text) {
            agyCandidateReply = extracted.text;
            agyCandidateSince = Date.now();
          }
        }
      }
      return;
    }

    if (!state.threadId) {
      const found = detectNewCodexThreadId(job.dir, knownCodex, marker, childEnv);
      if (found) {
        state.threadId = found;
        state.address = 'codex:' + found;
        registerSpawnedPeerInRoom(state.address, job.dir, child.pid, 'busy', job.roomHome);
        saveSpawnState(state, job.roomHome);
      }
    }
    if (state.threadId) {
      const activeTurn = codexActiveTurnId(state.threadId, childEnv);
      if (activeTurn !== null) {
        if (state.status !== 'working') {
          state.status = 'working';
          registerSpawnedPeerInRoom(state.address, job.dir, child.pid, 'busy', job.roomHome);
          saveSpawnState(state, job.roomHome);
        }
        return;
      }
      const rolloutPath = findCodexRolloutPath(state.threadId, childEnv);
      if (rolloutPath) {
        const extracted = extractCodexRolloutReply(rolloutPath, marker);
        const replyText = extracted?.text || null;
        if (replyText && replyText !== lastReportedReply) {
          lastReportedReply = replyText;
          state.rounds = (state.rounds || 0) + 1;
          state.lastReply = replyText;
          state.status = 'idle';
          state.turnAt = extracted.completedAt || Date.now();
          registerSpawnedPeerInRoom(state.address, job.dir, child.pid, 'idle', job.roomHome);
          saveSpawnState(state, job.roomHome);
          await notifySpawner(job, state, 'idle', `第 ${state.rounds} 轮已完成`, replyText);
        }
      }
    }
  };

  while (!exited) {
    await Promise.race([exitPromise, new Promise((r) => setTimeout(r, deps.pollMs ?? POLL_INTERVAL_MS))]);
    await inspectProgress();
  }

  // Final pass after exit
  await inspectProgress();
  if (headless && state.log) {
    try {
      const parsed = parseHeadlessOutput(job.host, readFileSync(state.log, 'utf8'));
      if (parsed.sessionId && !state.address) {
        if (job.host === 'agy') state.sessionId = parsed.sessionId;
        else state.threadId = parsed.sessionId;
        state.address = `${job.host === 'agy' ? 'antigravity' : 'codex'}:${parsed.sessionId}`;
      }
      if (parsed.reply && !state.lastReply) {
        state.lastReply = parsed.reply;
        state.rounds = Math.max(1, state.rounds || 0);
      }
    } catch {}
  }

  state.exited = true;
  state.exitCode = exitCode;
  state.status = exitCode === 0 ? 'exited' : 'failed';
  state.turnAt = Date.now();
  saveSpawnState(state, job.roomHome);
  if (state.address) {
    registerSpawnedPeerInRoom(state.address, job.dir, null, 'offline', job.roomHome);
  }
  if ((state.rounds || 0) === 0 || exitCode !== 0) {
    await notifySpawner(job, state, 'exited', `进程已退出（退出码 ${String(exitCode)}）`, state.lastReply);
  }

  process.off('SIGINT', ignoreSig);
  process.off('SIGHUP', ignoreSig);
  if (forwardTerm) process.off('SIGTERM', forwardTerm);
  return exitCode ?? 1;
}

export async function spawnNativeSession(options, env = process.env, deps = {}) {
  assertAllowedRuntime(env);
  const home = resolve(options.home || roomHomeDir(env));
  const host = normalizeSpawnHost(options.host || 'agy');
  const dir = resolve(options.dir || process.cwd());
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('Expected an existing workspace directory.');
  }
  const prompt = String(options.prompt ?? '').trim();
  if (!prompt) throw new Error('A task prompt is required.');

  const picked = pickLauncher(options.via, { env, ...(deps.launcherEnv || {}) });
  if (!picked.ok) throw new Error(picked.detail);
  const launcher = picked.launcher;

  pruneSpawnFiles(home);
  const job = createSpawnJob(
    {
      dir,
      host,
      prompt,
      resumeId: options.resumeId || null,
      model: options.model || null,
      extraArgs: Array.isArray(options.extraArgs) ? options.extraArgs : [],
      title: options.title || null,
      launcher,
      focus: Boolean(options.focus),
      spawner: options.spawner ?? null,
      larkDemandId: options.larkDemandId || null
    },
    home
  );
  const label = spawnLabel(dir, job.id, job.title);
  const selfCmd = deps.selfCmd || roomSelfCommand(env);

  if (launcher === 'headless') {
    const clean = stripHostSessionEnv(env, { ROOM_HOME: home });
    delete clean.BUN_BE_BUN;
    delete clean.ROOM_STANDALONE;
    const child = spawn(selfCmd[0], [...selfCmd.slice(1), SPAWN_RUN_COMMAND, job.id, home], {
      cwd: dir,
      env: clean,
      detached: true,
      stdio: 'ignore'
    });
    child.unref();
    const state = await waitForSpawnState(job.id, deps.waitMs ?? 3000, home);
    return {
      ok: true,
      id: job.id,
      host,
      launcher,
      dir,
      label,
      address: state?.address || (job.resumeId ? `${host === 'agy' ? 'antigravity' : 'codex'}:${job.resumeId}` : null),
      pid: state?.childPid ?? state?.wrapperPid ?? null,
      status: state?.status || 'starting',
      log: spawnLogPath(job.id, home)
    };
  }

  const cmd = launchCommand(launcher, selfCmd, job.id, dir, label, home, {
    insideTmux: Boolean(env?.TMUX),
    title: label,
    focus: Boolean(options.focus)
  });
  const opened = (deps.openTerminal || openTerminal)(cmd, launcher);
  if (!opened.ok) {
    dropSpawnJob(job.id, home);
    return { ok: false, launcher, error: opened.detail };
  }
  const state = await waitForSpawnState(job.id, deps.waitMs ?? 4000, home);
  return {
    ok: true,
    id: job.id,
    host,
    launcher,
    dir,
    label,
    opened: opened.opened ?? null,
    address: state?.address || (job.resumeId ? `${host === 'agy' ? 'antigravity' : 'codex'}:${job.resumeId}` : null),
    pid: state?.childPid ?? state?.wrapperPid ?? null,
    status: state?.status || 'starting'
  };
}

export function spawnedEntries(home = roomHomeDir(), { all = false } = {}) {
  const now = Date.now();
  const records = listSpawns(home);
  const out = [];
  for (const { job, state } of records) {
    const alive = !state.exited && (pidAlive(state.childPid) || pidAlive(state.wrapperPid));
    const status = alive ? (state.status || 'working') : (state.status === 'failed' ? 'failed' : 'exited');
    if (!all && !alive && now - (state.turnAt || state.started || 0) > 86_400_000) continue;
    out.push({
      id: job.id,
      host: job.host,
      launcher: job.launcher,
      dir: job.dir,
      title: job.title,
      address: state.address || null,
      status,
      alive,
      rounds: state.rounds || 0,
      started: state.started,
      turnAt: state.turnAt || null,
      muted: isSpawnMuted(job.id, home),
      spawner: job.spawner || null,
      error: state.error || null
    });
  }
  return out;
}

export async function spawnCommand(rawArgs, env = process.env) {
  assertAllowedRuntime(env);
  const { values, positionals } = parseArgs({
    args: rawArgs,
    allowPositionals: true,
    options: {
      host: { type: 'string' },
      via: { type: 'string' },
      title: { type: 'string' },
      resume: { type: 'string' },
      model: { type: 'string' },
      focus: { type: 'boolean' },
      'no-report': { type: 'boolean' },
      json: { type: 'boolean' },
      human: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }
    }
  });
  const mode = outputMode(values);
  if (values.help || positionals[0] === 'help' || !positionals.length) {
    console.log(mode === 'json' ? JSON.stringify({ usage: spawnUsage }) : spawnUsage);
    return;
  }
  const [dir, ...promptParts] = positionals;
  const prompt = promptParts.join(' ').trim();
  if (!prompt) throw new Error('用法：room spawn <目录> [--host agy|codex] -- <任务正文>');
  const spawner = values['no-report'] ? null : currentSession(env);
  const res = await spawnNativeSession(
    {
      dir,
      host: values.host || 'agy',
      via: values.via,
      title: values.title,
      resumeId: values.resume,
      model: values.model,
      focus: Boolean(values.focus),
      spawner,
      prompt
    },
    env
  );
  if (!res.ok) throw new Error(res.error || 'Failed to launch terminal session.');
  if (mode === 'json') return console.log(JSON.stringify(res));
  const lines = [
    `已通过 ${res.launcher} 启动原生 ${res.host} 会话`,
    `ID    ${res.id}`,
    `目录  ${res.dir}`,
    `标签  ${res.label}`,
    ...(res.address ? [`地址  ${res.address}`] : []),
    `状态  ${res.status}`
  ];
  console.log(lines.join('\n'));
}

export function spawnedCommand(rawArgs, env = process.env) {
  assertAllowedRuntime(env);
  const { values } = parseArgs({
    args: rawArgs,
    allowPositionals: true,
    options: {
      all: { type: 'boolean' },
      json: { type: 'boolean' },
      human: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }
    }
  });
  const mode = outputMode(values);
  if (values.help) {
    console.log(mode === 'json' ? JSON.stringify({ usage: spawnUsage }) : spawnUsage);
    return;
  }
  const entries = spawnedEntries(roomHomeDir(env), { all: Boolean(values.all) });
  if (mode === 'json') return console.log(JSON.stringify({ entries }));
  if (!entries.length) return console.log('当前没有通过 room spawn 拉起的会话。');
  const lines = ['已拉起的原生会话'];
  for (const e of entries) {
    const target = e.address || `${e.host}:${e.id.slice(0, 8)}`;
    const flags = [e.launcher, e.status, `轮次 ${e.rounds}`, ...(e.muted ? ['已静音'] : [])].join(' · ');
    lines.push(`  ${target}  [${flags}]  ${e.dir}`);
  }
  console.log(lines.join('\n'));
}

export function unwatchSpawnCommand(rawArgs, env = process.env) {
  assertAllowedRuntime(env);
  const { values, positionals } = parseArgs({
    args: rawArgs,
    allowPositionals: true,
    options: { json: { type: 'boolean' }, human: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }
  });
  const mode = outputMode(values);
  if (values.help || positionals.length !== 1) {
    throw new Error('用法：room unwatch <spawn-id|会话地址>');
  }
  const home = roomHomeDir(env);
  const needle = positionals[0].trim().toLowerCase();
  const match = listSpawns(home).find(
    ({ job, state }) =>
      job.id.toLowerCase() === needle ||
      job.id.toLowerCase().startsWith(needle) ||
      (state.address && state.address.toLowerCase() === needle)
  );
  if (!match) throw new Error('未找到对应的 spawn 会话：' + positionals[0]);
  muteSpawn(match.job.id, home);
  const out = { id: match.job.id, address: match.state.address || null, muted: true };
  console.log(mode === 'json' ? JSON.stringify(out) : `已停止 ${out.address || out.id} 的回合通知。`);
}
