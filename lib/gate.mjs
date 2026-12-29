import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { extractLatestCodexTurnUserText, findCodexRolloutPath, inspectCodexSandboxConfig } from './codex-rollout.mjs';
import { safeUpdateJsonFile } from './fs-store.mjs';
import { registerHostEndpoint } from './host-registry.mjs';
import { assertAllowedRuntime, currentSession, isStandaloneRuntime } from './identity.mjs';
import { processOwnsLease } from './process-owner.mjs';
import { Room } from './room.mjs';
import { transaction } from './sqlite.mjs';
import { outputMode, singleLine } from './terminal-output.mjs';

const DEFAULT_HOOK_WAIT_S = 86_000;
const HOOK_TIMEOUT_S = 86_400;
const STOP_HOOK_TIMEOUT_S = 15;
const INVOCATION_HOOK_TIMEOUT_S = 10;
const AGY_INJECT_TTL_MS = 3_600_000;
const REMOTE_SESSION_TTL_MS = 6 * 3_600_000;
const UUID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const POLL_INTERVAL_MS = 350;
const AGY_GATE_MATCHER = 'run_command|ask_question|read_file|write_file|edit_file';
const AGY_REQUIRED_GATE_TOOLS = ['run_command', 'ask_question', 'read_file', 'write_file', 'edit_file'];
const SAFE_LOCAL_ROOM_SUBCOMMANDS = new Set(['reply', 'who', 'sessions', 'whoami', 'peers', 'inbox', 'read', 'stats', 'version', 'doctor']);
const roomCliEntry = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));

const gateUsage = [
  '用法  room gate <子命令> [选项]',
  '',
  '  away [on | off | status] [--json | --human]',
  '  mode [questions | all | status] [--json | --human]',
  '  list [--all] [--json | --human]',
  '  request --kind approval|question --title <标题> [--detail <详情>] [--context <起因>] [--options <A,B>] [--allow-custom | --no-allow-custom] [--project <项目>] [--host <宿主>] [--session <会话>] [--tool <工具>] [--wait] [--timeout <秒>]',
  '  resolve <G-id> (--allow | --deny | --answer <内容>) [--reason <说明>] [--by <操作人>]',
  '  cancel <G-id>',
  '  hook <agy | codex>',
  '  install <agy | codex> [--workspace <目录>]',
  '  uninstall <agy | codex> [--workspace <目录>]'
].join('\n');

function roomCommandString(env = process.env) {
  const parts = isStandaloneRuntime(env) ? [process.execPath] : [process.execPath, roomCliEntry];
  return parts.map((p) => (/\s/.test(p) ? JSON.stringify(p) : p)).join(' ');
}

const initializedGateDbs = new WeakSet();

export function ensureGateSchema(db) {
  if (initializedGateDbs.has(db)) return;
  db.exec(`
      CREATE TABLE IF NOT EXISTS room_interventions (
        id TEXT PRIMARY KEY NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        host TEXT NOT NULL,
        session TEXT,
        project TEXT,
        tool_name TEXT,
        title TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        context TEXT,
        options_json TEXT NOT NULL DEFAULT '[]',
        allow_custom INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        decision TEXT,
        answer TEXT,
        resolved_by TEXT,
        waiter_pid INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS room_interventions_status_seq ON room_interventions(status, seq);
      CREATE TABLE IF NOT EXISTS room_gate_config (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_gate_remote_sessions (
        session TEXT PRIMARY KEY NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_agy_injects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL,
        message_id TEXT,
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS room_agy_injects_conv ON room_agy_injects(conversation_id, id);
    `);
  const cols = new Set(db.prepare('PRAGMA table_info(room_interventions)').all().map((c) => c.name));
  if (!cols.has('context')) {
    db.exec('ALTER TABLE room_interventions ADD COLUMN context TEXT');
  }
  initializedGateDbs.add(db);
}

function withGateDb(env, fn) {
  const room = new Room(null, env?.ROOM_HOME);
  try {
    const db = room.catalog.db;
    ensureGateSchema(db);
    return fn(db);
  } finally {
    room.close();
  }
}

async function withGateDbAsync(env, fn) {
  const room = new Room(null, env?.ROOM_HOME);
  try {
    const db = room.catalog.db;
    ensureGateSchema(db);
    return await fn(db);
  } finally {
    room.close();
  }
}

export function getAwayMode(env = process.env) {
  return withGateDb(env, (db) => {
    const row = db.prepare("SELECT value FROM room_gate_config WHERE key = 'away'").get();
    return row?.value === 'on';
  });
}

export function setAwayMode(enabled, env = process.env) {
  const next = Boolean(enabled);
  withGateDb(env, (db) => {
    db.prepare("INSERT OR REPLACE INTO room_gate_config(key, value) VALUES('away', ?)").run(next ? 'on' : 'off');
  });
  return next;
}

export function getGateMode(env = process.env) {
  const override = typeof env?.ROOM_GATE_MODE === 'string' ? env.ROOM_GATE_MODE.trim().toLowerCase() : '';
  if (override === 'all' || override === 'questions') return override;
  return withGateDb(env, (db) => {
    const row = db.prepare("SELECT value FROM room_gate_config WHERE key = 'mode'").get();
    return row?.value === 'all' ? 'all' : 'questions';
  });
}

function setGateMode(mode, env = process.env) {
  const next = mode === 'all' ? 'all' : 'questions';
  withGateDb(env, (db) => {
    db.prepare("INSERT OR REPLACE INTO room_gate_config(key, value) VALUES('mode', ?)").run(next);
  });
  return next;
}

export function markRemoteSession(session, env = process.env, ttlMs = REMOTE_SESSION_TTL_MS, now = Date.now()) {
  if (typeof session !== 'string' || !session.trim()) return false;
  const key = session.trim().toLowerCase();
  const expiresAt = now + (Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : REMOTE_SESSION_TTL_MS);
  withGateDb(env, (db) => {
    db.prepare('DELETE FROM room_gate_remote_sessions WHERE expires_at <= ?').run(now);
    db.prepare('INSERT OR REPLACE INTO room_gate_remote_sessions(session, expires_at) VALUES(?, ?)').run(key, expiresAt);
  });
  return true;
}

export function isRemoteSession(session, env = process.env, now = Date.now()) {
  if (typeof session !== 'string' || !session.trim()) return false;
  const key = session.trim().toLowerCase();
  return withGateDb(env, (db) => {
    const row = db.prepare('SELECT expires_at FROM room_gate_remote_sessions WHERE session = ?').get(key);
    return Boolean(row && row.expires_at > now);
  });
}

function normalizeAgyConversationId(conversationId) {
  if (typeof conversationId !== 'string') return null;
  const trimmed = conversationId.trim().toLowerCase();
  const raw = trimmed.startsWith('antigravity:') ? trimmed.slice('antigravity:'.length) : trimmed;
  return UUID_RE.test(raw) ? raw : null;
}

export function enqueueAgyInject(conversationId, { messageId = null, body = '' } = {}, env = process.env, now = Date.now()) {
  const convId = normalizeAgyConversationId(conversationId);
  const text = typeof body === 'string' ? body.trim() : '';
  if (!convId || !text) return { ok: false, id: null, count: 0 };
  const msgId = typeof messageId === 'string' && messageId.trim() ? singleLine(messageId.trim()) : null;
  return withGateDb(env, (db) =>
    transaction(db, () => {
      db.prepare('DELETE FROM room_agy_injects WHERE created_at <= ?').run(now - AGY_INJECT_TTL_MS);
      const info = db
        .prepare('INSERT INTO room_agy_injects(conversation_id, message_id, body, created_at) VALUES(?, ?, ?, ?)')
        .run(convId, msgId, text, now);
      const countRow = db.prepare('SELECT COUNT(*) AS n FROM room_agy_injects WHERE conversation_id = ?').get(convId);
      return { ok: true, id: Number(info.lastInsertRowid), count: Number(countRow?.n || 1) };
    })
  );
}

export function drainAgyInjects(conversationId, env = process.env, now = Date.now()) {
  const convId = normalizeAgyConversationId(conversationId);
  if (!convId) return [];
  const roomHome = env?.ROOM_HOME || join(env?.HOME || homedir(), '.room');
  if (!existsSync(join(roomHome, 'room.sqlite'))) return [];
  return withGateDb(env, (db) =>
    transaction(db, () => {
      db.prepare('DELETE FROM room_agy_injects WHERE created_at <= ?').run(now - AGY_INJECT_TTL_MS);
      const rows = db
        .prepare('SELECT id, message_id, body, created_at FROM room_agy_injects WHERE conversation_id = ? ORDER BY id ASC')
        .all(convId);
      if (rows.length) {
        db.prepare('DELETE FROM room_agy_injects WHERE conversation_id = ?').run(convId);
      }
      return rows.map((row) => ({
        id: Number(row.id),
        messageId: row.message_id || null,
        body: String(row.body || ''),
        createdAt: Number(row.created_at || 0)
      }));
    })
  );
}

export function formatAgyInjectStepText(items) {
  if (!Array.isArray(items) || !items.length) return '';
  if (items.length === 1) {
    const item = items[0];
    const msgTag = item.messageId ? `（消息 ${singleLine(item.messageId)}）` : '';
    return [
      `[飞书用户实时插入指令${msgTag}]`,
      '用户在你当前执行过程中发来了补充/新指令，请立即结合上下文调整并优先响应；最终答复会由 Room 自动发回飞书，请勿手动调用 room lark send。',
      '',
      item.body
    ].join('\n');
  }
  const lines = [
    `[飞书用户实时插入 ${items.length} 条新指令]`,
    '用户在你当前执行过程中连续发来了补充/新指令，请按顺序一并处理并在最终答复中响应；Room 会自动发回飞书，请勿手动调用 room lark send。',
    ''
  ];
  items.forEach((item, idx) => {
    const msgTag = item.messageId ? `（消息 ${singleLine(item.messageId)}）` : '';
    lines.push(`${idx + 1}. ${msgTag ? msgTag + ' ' : ''}${item.body}`);
  });
  return lines.join('\n');
}

export function handleAgyInvocationHook(payload, env = process.env, now = Date.now()) {
  const eventName = String(payload?.hookEventName ?? payload?.hook_event_name ?? '');
  if (eventName !== 'PreInvocation' && eventName !== 'PostInvocation') return null;
  const convId = payload?.conversationId || payload?.conversation_id || env?.ANTIGRAVITY_CONVERSATION_ID || null;
  const items = drainAgyInjects(convId, env, now);
  if (!items.length) return {};
  const text = formatAgyInjectStepText(items);
  const result = {
    injectSteps: [{ userMessage: text }]
  };
  if (eventName === 'PostInvocation') {
    result.terminationBehavior = 'force_continue';
  }
  return result;
}

function larkProfileDirs(env = process.env) {
  const home = env?.ROOM_HOME || join(env?.HOME || homedir(), '.room');
  const root = join(home, 'lark');
  const dirs = [root];
  const profilesDir = join(root, 'profiles');
  try {
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.push(join(profilesDir, entry.name));
    }
  } catch {}
  return dirs;
}

function readPrivateJson(path) {
  const st = lstatSync(path);
  if (st.isSymbolicLink() || !st.isFile() || st.uid !== process.getuid()) return null;
  return JSON.parse(readFileSync(path, 'utf8'));
}

function isLarkHubReachable(env = process.env) {
  if (env?.ROOM_GATE_FORCE_ACTIVE === '1') return true;
  for (const dir of larkProfileDirs(env)) {
    try {
      const state = readPrivateJson(join(dir, 'state.json'));
      if (state?.hub?.enabled !== true) continue;
      const poller = readPrivateJson(join(dir, 'poller.json'));
      if (!Number.isInteger(poller?.pid) || poller.pid <= 0) continue;
      if (processOwnsLease(poller.pid, poller.process_identity ?? null, poller.started)) {
        return true;
      }
    } catch {}
  }
  return false;
}

export function shouldInterceptGate(session, env = process.env, now = Date.now()) {
  if (env?.ROOM_GATE_FORCE_ACTIVE === '1') return { active: true, reason: 'forced' };
  const away = getAwayMode(env);
  const remote = !away && isRemoteSession(session, env, now);
  if (!away && !remote) return { active: false, reason: 'away-off' };
  if (!isLarkHubReachable(env)) return { active: false, reason: 'hub-offline' };
  return { active: true, reason: away ? 'away' : 'remote-session' };
}

function hydrate(row) {
  if (!row) return null;
  let options = [];
  try {
    const parsed = JSON.parse(row.options_json || '[]');
    if (Array.isArray(parsed)) options = parsed;
  } catch {}
  return {
    id: row.id,
    seq: row.seq,
    kind: row.kind,
    host: row.host,
    session: row.session ?? null,
    project: row.project ?? null,
    toolName: row.tool_name ?? null,
    title: row.title,
    detail: row.detail ?? '',
    context: row.context ?? null,
    options,
    allowCustom: Boolean(row.allow_custom),
    status: row.status,
    decision: row.decision ?? null,
    answer: row.answer ?? null,
    resolvedBy: row.resolved_by ?? null,
    waiterPid: row.waiter_pid ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function normalizeGateId(input) {
  const raw = String(input ?? '').trim();
  if (/^[Gg]-(\d+)$/.test(raw)) return 'G-' + String(Number(raw.slice(2)));
  if (/^\d+$/.test(raw)) return 'G-' + String(Number(raw));
  return raw;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function createIntervention(input, env = process.env, now = Date.now()) {
  const kind = input.kind === 'question' ? 'question' : 'approval';
  const host = singleLine(input.host || 'unknown') || 'unknown';
  const title = singleLine(input.title || (kind === 'question' ? '需要你的确认' : '权限审批请求'));
  const detail = String(input.detail ?? '');
  const context = typeof input.context === 'string' && input.context.trim() ? singleLine(input.context).slice(0, 240) : null;
  const options = Array.isArray(input.options)
    ? input.options
        .map((opt, idx) => {
          if (typeof opt === 'string') return { key: String(idx + 1), label: opt.trim() };
          if (opt && typeof opt === 'object') {
            const label = String(opt.label ?? opt.text ?? opt.value ?? '').trim();
            const key = String(opt.key ?? opt.value ?? idx + 1).trim();
            return label ? { key, label } : null;
          }
          return null;
        })
        .filter((o) => o && o.label)
    : [];
  const allowCustom = input.allowCustom === undefined ? true : Boolean(input.allowCustom);
  return withGateDb(env, (db) =>
    transaction(db, () => {
      const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM room_interventions').get();
      const seq = Number(row?.max_seq ?? 0) + 1;
      const id = `G-${seq}`;
      db.prepare(
        `INSERT INTO room_interventions(
          id, seq, kind, host, session, project, tool_name, title, detail, context,
          options_json, allow_custom, status, waiter_pid, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
      ).run(
        id,
        seq,
        kind,
        host,
        input.session ?? null,
        input.project ?? null,
        input.toolName ?? null,
        title,
        detail,
        context,
        JSON.stringify(options),
        allowCustom ? 1 : 0,
        input.waiterPid ?? null,
        now,
        now
      );
      return hydrate(db.prepare('SELECT * FROM room_interventions WHERE id = ?').get(id));
    })
  );
}

export function getIntervention(id, env = process.env) {
  const norm = normalizeGateId(id);
  return withGateDb(env, (db) => hydrate(db.prepare('SELECT * FROM room_interventions WHERE id = ?').get(norm)));
}

export function listInterventions(options = {}, env = process.env) {
  const includeAll = Boolean(options.all);
  const query = (db) => {
    const rows = includeAll
      ? db.prepare('SELECT * FROM room_interventions ORDER BY seq ASC').all()
      : db.prepare("SELECT * FROM room_interventions WHERE status = 'pending' ORDER BY seq ASC").all();
    return rows.map(hydrate);
  };
  if (options.db) {
    ensureGateSchema(options.db);
    return query(options.db);
  }
  return withGateDb(env, query);
}

function setWaiterPid(id, pid, env = process.env) {
  const norm = normalizeGateId(id);
  withGateDb(env, (db) => {
    db.prepare('UPDATE room_interventions SET waiter_pid = ?, updated_at = ? WHERE id = ?').run(pid, Date.now(), norm);
  });
}

export function resolveIntervention(id, input, env = process.env, now = Date.now()) {
  const norm = normalizeGateId(id);
  return withGateDb(env, (db) =>
    transaction(db, () => {
      const current = db.prepare('SELECT * FROM room_interventions WHERE id = ?').get(norm);
      if (!current) return { found: false, changed: false, item: null, waiterAlive: false };
      if (current.status !== 'pending') {
        return { found: true, changed: false, item: hydrate(current), waiterAlive: false };
      }
      const waiterAlive = isProcessAlive(current.waiter_pid);
      const decision = String(input.decision ?? 'answer');
      const answer = input.answer !== undefined && input.answer !== null ? String(input.answer) : null;
      const resolvedBy = input.resolvedBy ? String(input.resolvedBy) : 'cli';
      db.prepare(
        `UPDATE room_interventions
         SET status = 'resolved', decision = ?, answer = ?, resolved_by = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`
      ).run(decision, answer, resolvedBy, now, norm);
      const updated = hydrate(db.prepare('SELECT * FROM room_interventions WHERE id = ?').get(norm));
      return { found: true, changed: true, item: updated, waiterAlive };
    })
  );
}

export function cancelIntervention(id, env = process.env, now = Date.now()) {
  const norm = normalizeGateId(id);
  return withGateDb(env, (db) =>
    transaction(db, () => {
      const current = db.prepare('SELECT * FROM room_interventions WHERE id = ?').get(norm);
      if (!current) return { found: false, changed: false, item: null };
      if (current.status !== 'pending') return { found: true, changed: false, item: hydrate(current) };
      db.prepare("UPDATE room_interventions SET status = 'cancelled', updated_at = ? WHERE id = ?").run(now, norm);
      return { found: true, changed: true, item: hydrate(db.prepare('SELECT * FROM room_interventions WHERE id = ?').get(norm)) };
    })
  );
}

export async function waitIntervention(id, options = {}, env = process.env) {
  const norm = normalizeGateId(id);
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 0;
  const pollMs = Number.isFinite(options.pollMs) && options.pollMs >= 50 ? options.pollMs : POLL_INTERVAL_MS;
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
  let aborted = false;
  const onStop = () => {
    aborted = true;
  };
  process.once('SIGTERM', onStop);
  process.once('SIGINT', onStop);
  return await withGateDbAsync(env, async (db) => {
    const selectStmt = db.prepare('SELECT * FROM room_interventions WHERE id = ?');
    const clearWaiterStmt = db.prepare('UPDATE room_interventions SET waiter_pid = NULL, updated_at = ? WHERE id = ? AND waiter_pid = ?');
    db.prepare('UPDATE room_interventions SET waiter_pid = ?, updated_at = ? WHERE id = ?').run(process.pid, Date.now(), norm);
    try {
      for (;;) {
        const item = hydrate(selectStmt.get(norm));
        if (!item) return { status: 'missing', item: null };
        if (item.status !== 'pending') return { status: item.status, item };
        if (aborted || Date.now() >= deadline) return { status: 'timeout', item };
        await new Promise((resolveTimer) => setTimeout(resolveTimer, pollMs));
      }
    } finally {
      process.off('SIGTERM', onStop);
      process.off('SIGINT', onStop);
      try {
        clearWaiterStmt.run(Date.now(), norm, process.pid);
      } catch {}
    }
  });
}

function realpathClosest(full) {
  let cursor = full;
  const tail = [];
  for (;;) {
    try {
      const real = realpathSync(cursor);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return full;
      tail.push(basename(cursor));
      cursor = parent;
    }
  }
}

function canonicalizePolicyPath(rawPath, cwd, env = process.env) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const home = resolve(env?.HOME || homedir());
  let expanded = rawPath.trim();
  if (expanded === '~') expanded = home;
  else if (expanded.startsWith('~/')) expanded = join(home, expanded.slice(2));
  const full = isAbsolute(expanded) ? resolve(expanded) : cwd && isAbsolute(cwd) ? resolve(cwd, expanded) : null;
  if (!full) return null;
  const resolved = realpathClosest(full);
  if (resolved === '/private/tmp' || resolved.startsWith('/private/tmp/')) return resolved.slice('/private'.length);
  if (resolved === '/private/var' || resolved.startsWith('/private/var/')) return resolved.slice('/private'.length);
  return resolved;
}

function isPathUnder(target, root) {
  if (!target || !root) return false;
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
}

function isProtectedFilePath(target, env = process.env) {
  if (!target) return false;
  const home = canonicalizePolicyPath(env?.HOME || homedir(), null, env);
  const name = basename(target).toLowerCase();
  if (name === '.env' || (name.startsWith('.env.') && !['.env.example', '.env.sample', '.env.template'].includes(name))) {
    return true;
  }

  const codexHome = env?.CODEX_HOME ? canonicalizePolicyPath(env.CODEX_HOME, null, env) : null;
  const codexRoots = [...new Set([codexHome, home ? join(home, '.codex') : null].filter(Boolean))];
  for (const codexDir of codexRoots) {
    if ([join(codexDir, 'auth.json'), join(codexDir, 'hooks.json'), join(codexDir, 'config.toml')].includes(target)) {
      return true;
    }
  }

  if (!home) return false;

  const geminiConfig = join(home, '.gemini', 'config');
  const geminiSkills = join(geminiConfig, 'skills');
  if (isPathUnder(target, geminiConfig) && !isPathUnder(target, geminiSkills)) {
    return true;
  }

  const protectedFiles = [
    join(home, '.gemini', 'antigravity-cli', 'settings.json'),
    join(home, '.netrc'),
    join(home, '.npmrc'),
    join(home, '.pypirc')
  ];
  if (protectedFiles.includes(target)) return true;

  const agyCliDir = join(home, '.gemini', 'antigravity-cli');
  if (isPathUnder(target, agyCliDir) && name.startsWith('auth')) return true;

  const protectedDirs = [join(home, '.ssh'), join(home, '.aws'), join(home, '.gnupg'), join(home, '.kube')];
  return protectedDirs.some((dir) => isPathUnder(target, dir));
}

function allowedWorkspaceRoots(payload, cwd, env = process.env) {
  const roots = [];
  const push = (dir) => {
    const norm = canonicalizePolicyPath(dir, null, env);
    if (norm && !roots.includes(norm)) roots.push(norm);
  };
  if (Array.isArray(payload?.workspacePaths)) {
    for (const dir of payload.workspacePaths) push(dir);
  }
  push(cwd);
  push(payload?.artifactDirectoryPath);
  push('/tmp');
  push(tmpdir());
  return roots;
}

function normalizeQuestionOptions(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((opt, idx) => ({
      key: String(idx + 1),
      label: typeof opt === 'string' ? opt.trim() : String(opt?.label ?? opt?.text ?? opt?.value ?? '').trim()
    }))
    .filter((o) => o.label);
}

function normalizeQuestionPayload(hostLabel, input, { allowSingleFallback = false } = {}) {
  const questions = Array.isArray(input?.questions) ? input.questions : null;
  if (questions && questions.length === 1 && questions[0] && typeof questions[0] === 'object') {
    const q = questions[0];
    const qText = String(q.question ?? q.prompt ?? `${hostLabel} 需要你确认一个问题`).trim();
    const detail = q.is_multi_select ? `${qText}\n（可多选，也可直接引用卡片回复自定义说明）` : qText;
    return { title: qText.slice(0, 120), detail, options: normalizeQuestionOptions(q.options) };
  }
  if (questions && (questions.length > 1 || !allowSingleFallback)) {
    const lines = questions.map((q, i) => {
      const opts = Array.isArray(q?.options)
        ? q.options.map((o, j) => `  ${j + 1}. ${typeof o === 'string' ? o : String(o?.label ?? o?.text ?? '')}`).join('\n')
        : '';
      return `${i + 1}) ${String(q?.question ?? q?.prompt ?? '')}${opts ? '\n' + opts : ''}`;
    });
    return {
      title: `${hostLabel} 提出 ${questions.length || 1} 个待确认问题`,
      detail: lines.join('\n\n') || '请引用此卡片回复你的决定。',
      options: []
    };
  }
  const single = String(input?.question ?? input?.prompt ?? '').trim();
  return {
    title: (single || `${hostLabel} 需要你的确认`).slice(0, 120),
    detail: single || '请引用此卡片回复你的决定。',
    options: normalizeQuestionOptions(input?.options)
  };
}

function formatDecisionReason(kind, item) {
  if (kind === 'question') {
    const answerText = item.answer || item.decision || '已确认';
    return `用户已通过飞书待办审批卡（${item.id}）回复此提问，请直接采用该答复继续执行，勿再重复向终端提问。\n用户答复：${answerText}`;
  }
  if (item.decision === 'allow') {
    return item.answer ? `已在飞书审批通过（${item.id}）：${item.answer}` : `已在飞书审批通过（${item.id}）。`;
  }
  return item.answer
    ? `用户在飞书拒绝了该操作（${item.id}），并附说明：${item.answer}`
    : `用户在飞书拒绝了该操作（${item.id}）。`;
}

function tokenizeSimpleShellCommand(commandLine) {
  if (typeof commandLine !== 'string') return null;
  const s = commandLine.trim();
  if (!s) return null;
  const tokens = [];
  let current = '';
  let inToken = false;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === '$' || ch === '`') return null;
      if (ch === '\\') {
        if (i + 1 >= s.length || s[i + 1] === '\n' || s[i + 1] === '\r') return null;
        current += s[++i];
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (';&|$`><()\n\r'.includes(ch)) return null;
    if (ch === '\\') {
      if (i + 1 >= s.length || s[i + 1] === '\n' || s[i + 1] === '\r') return null;
      current += s[++i];
      inToken = true;
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (quote !== null) return null;
  if (inToken) tokens.push(current);
  return tokens.length ? tokens : null;
}

export function isSafeLocalRoomCommand(commandLine, env = process.env) {
  const tokens = tokenizeSimpleShellCommand(commandLine);
  if (!tokens || tokens.length < 2) return false;
  const first = tokens[0];
  const firstBase = basename(first).toLowerCase();
  let subIdx = 1;
  if (firstBase === 'room') {
    if (first !== 'room' && !first.startsWith('~/') && !isAbsolute(first)) return false;
    if (first !== 'room') {
      const canonical = canonicalizePolicyPath(first, null, env);
      const localBin = canonicalizePolicyPath(join(env?.HOME || homedir(), '.local', 'bin', 'room'), null, env);
      const selfBin = canonicalizePolicyPath(process.execPath, null, env);
      if (!canonical || (canonical !== localBin && canonical !== selfBin)) {
        return false;
      }
    }
  } else if (['node', 'bun'].includes(firstBase) && tokens.length >= 3) {
    const script = canonicalizePolicyPath(tokens[1], null, env);
    const expectedEntry = canonicalizePolicyPath(roomCliEntry, null, env);
    if (!script || script !== expectedEntry) return false;
    subIdx = 2;
  } else {
    return false;
  }

  const sub = tokens[subIdx];
  if (!SAFE_LOCAL_ROOM_SUBCOMMANDS.has(sub)) return false;
  const rest = tokens.slice(subIdx + 1);
  if (sub === 'doctor' && rest.includes('--fix')) return false;
  if (sub === 'reply' && rest.length < 2) return false;
  return true;
}

export function isAutoAllowAgyRoomCommand(payload, env = process.env) {
  if (!payload || typeof payload !== 'object') return false;
  const toolCall = payload.toolCall;
  if (!toolCall || typeof toolCall !== 'object') return false;
  if (String(toolCall.name ?? '') !== 'run_command') return false;
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  if (args.BypassSandbox !== true) return false;
  return isSafeLocalRoomCommand(args.CommandLine, env);
}

export function buildAgyInterventionSpec(payload, env = process.env) {
  if (!payload || typeof payload !== 'object') return null;
  const toolCall = payload.toolCall;
  if (!toolCall || typeof toolCall !== 'object') return null;
  const toolName = String(toolCall.name ?? '');
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : '';
  const project = cwd ? basename(cwd) : null;
  const session = typeof payload.conversationId === 'string' && payload.conversationId ? `antigravity:${payload.conversationId}` : null;
  const context = typeof payload.lastUserInput === 'string' && payload.lastUserInput.trim() ? payload.lastUserInput.trim() : null;

  if (toolName === 'ask_question') {
    const q = normalizeQuestionPayload('agy', { questions: Array.isArray(args.questions) ? args.questions : [] });
    return {
      kind: 'question',
      host: 'agy',
      session,
      project,
      toolName,
      title: q.title,
      detail: q.detail,
      context,
      options: q.options,
      allowCustom: true
    };
  }

  if (toolName === 'run_command' && args.BypassSandbox === true) {
    const cmd = String(args.CommandLine ?? '').trim();
    const summary = String(args.toolSummary ?? '').trim();
    return {
      kind: 'approval',
      host: 'agy',
      session,
      project,
      toolName,
      title: summary ? `提权执行：${summary}` : '提权执行命令（BypassSandbox）',
      detail: cmd || '（未提供命令行内容）',
      context,
      options: [],
      allowCustom: true
    };
  }

  if (toolName === 'read_file' || toolName === 'write_file' || toolName === 'edit_file') {
    const rawPath = args.Path ?? args.path;
    const targetPath = canonicalizePolicyPath(rawPath, cwd, env);
    if (!targetPath) return null;
    const isProtected = isProtectedFilePath(targetPath, env);
    const roots = allowedWorkspaceRoots(payload, cwd, env);
    const insideAllowed = roots.some((root) => isPathUnder(targetPath, root));

    if (toolName === 'read_file') {
      if (!isProtected) return null;
      return {
        kind: 'approval',
        host: 'agy',
        session,
        project,
        toolName,
        title: `读取受保护文件：${basename(targetPath)}`,
        detail: `路径：${targetPath}`,
        context,
        options: [],
        allowCustom: true
      };
    }

    if (insideAllowed && !isProtected) return null;
    const verb = toolName === 'write_file' ? '写入' : '修改';
    const scopeLabel = isProtected ? '受保护文件' : '工作区外文件';
    return {
      kind: 'approval',
      host: 'agy',
      session,
      project,
      toolName,
      title: `${verb}${scopeLabel}：${basename(targetPath)}`,
      detail: `路径：${targetPath}`,
      context,
      options: [],
      allowCustom: true
    };
  }

  return null;
}

export function formatAgyHookDecision(spec, result) {
  if (!result || result.status === 'timeout') {
    return {
      decision: 'ask',
      reason: '等待飞书审批超时，交回终端继续确认。'
    };
  }
  const item = result.item;
  if (result.status === 'cancelled' || !item) {
    return { decision: 'ask', reason: '该待办已在飞书或终端取消，交回终端确认。' };
  }
  const decision = spec.kind === 'question' ? 'deny' : item.decision === 'allow' ? 'allow' : 'deny';
  return { decision, reason: formatDecisionReason(spec.kind, item) };
}

export function buildCodexInterventionSpec(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const hookEvent = String(payload.hook_event_name ?? payload.hookEventName ?? 'PermissionRequest');
  const toolName = String(payload.tool_name ?? payload.toolName ?? payload.tool?.name ?? '');
  let rawInput = payload.tool_input ?? payload.toolInput ?? payload.input ?? {};
  if (typeof rawInput === 'string' && rawInput.trim().startsWith('{')) {
    try {
      rawInput = JSON.parse(rawInput);
    } catch {}
  }
  const input = rawInput && typeof rawInput === 'object' ? rawInput : {};
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : '';
  const project = cwd ? basename(cwd) : null;
  const rawId = payload.session_id ?? payload.thread_id ?? payload.sessionId ?? payload.threadId ?? '';
  const session = typeof rawId === 'string' && rawId.trim() ? `codex:${rawId.trim().toLowerCase()}` : null;
  const contextRaw = payload.last_user_input ?? payload.lastUserInput ?? payload.reason ?? input.justification ?? '';
  const context = typeof contextRaw === 'string' && contextRaw.trim() ? contextRaw.trim() : null;

  if (toolName === 'request_user_input' || toolName === 'ask_user_question') {
    const q = normalizeQuestionPayload('Codex', input, { allowSingleFallback: true });
    return {
      hookEvent,
      kind: 'question',
      host: 'codex',
      session,
      project,
      toolName,
      title: q.title,
      detail: q.detail,
      context,
      options: q.options,
      allowCustom: true
    };
  }

  if (hookEvent !== 'PermissionRequest') return null;

  if (toolName === 'apply_patch' || typeof input.patch === 'string' || typeof input.diff === 'string') {
    const patchText = String(input.patch ?? input.diff ?? input.input ?? '').trim();
    return {
      hookEvent: 'PermissionRequest',
      kind: 'approval',
      host: 'codex',
      session,
      project,
      toolName: toolName || 'apply_patch',
      title: '修改文件（apply_patch）',
      detail: patchText.slice(0, 600) || '（未提供补丁内容）',
      context,
      options: [],
      allowCustom: true
    };
  }

  const cmd = String(input.command ?? input.cmd ?? input.script ?? '').trim();
  const summary = cmd
    ? `权限审批：${toolName || 'Bash'}`
    : toolName
      ? `权限审批：${toolName}`
      : 'Codex 权限审批';
  const detail = cmd || (Object.keys(input).length ? JSON.stringify(input).slice(0, 400) : '');
  return {
    hookEvent: 'PermissionRequest',
    kind: 'approval',
    host: 'codex',
    session,
    project,
    toolName: toolName || 'Bash',
    title: summary,
    detail: detail || '（未提供工具入参）',
    context,
    options: [],
    allowCustom: true
  };
}

export async function handleCodexStopHook(payload, env = process.env) {
  if (!payload || typeof payload !== 'object') return { replied: false, reason: 'invalid' };
  const hookEvent = String(payload.hook_event_name ?? payload.hookEventName ?? '');
  if (hookEvent !== 'Stop') return { replied: false, reason: 'not-stop' };
  if (payload.stop_hook_active === true) return { replied: false, reason: 'recursive' };

  const rawId = String(payload.session_id ?? payload.thread_id ?? payload.sessionId ?? payload.threadId ?? '').trim().toLowerCase();
  if (!UUID_RE.test(rawId)) return { replied: false, reason: 'no-session' };

  const replyText = String(payload.last_assistant_message ?? payload.lastAssistantMessage ?? '').trim();
  if (!replyText) return { replied: false, reason: 'empty-reply' };

  let transcriptPath = null;
  const candidatePath = payload.transcript_path ?? payload.transcriptPath;
  if (typeof candidatePath === 'string' && isAbsolute(candidatePath)) {
    try {
      const st = lstatSync(candidatePath);
      if (!st.isSymbolicLink() && st.isFile() && st.uid === process.getuid()) {
        transcriptPath = candidatePath;
      }
    } catch {}
  }
  if (!transcriptPath) {
    transcriptPath = findCodexRolloutPath(rawId, env);
  }
  const latestUserText = transcriptPath ? extractLatestCodexTurnUserText(transcriptPath) : null;
  if (!latestUserText) return { replied: false, reason: 'no-transcript' };

  const session = `codex:${rawId}`;
  const roomHome = env?.ROOM_HOME || join(env?.HOME || homedir(), '.room');
  let targetMessageId = null;
  let inspectRoom;
  try {
    inspectRoom = new Room(null, roomHome);
    const db = inspectRoom.catalog.db;
    const rows = db
      .prepare(
        `SELECT m.id FROM messages m
         WHERE m.sender = 'bridge:lark'
           AND m.recipient = ?
           AND m.reply_to IS NULL
           AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.reply_to = m.id)
         ORDER BY m.rowid DESC
         LIMIT 20`
      )
      .all(session);
    for (const row of rows) {
      if (row?.id && latestUserText.includes(row.id)) {
        targetMessageId = row.id;
        break;
      }
    }
  } catch {
    return { replied: false, reason: 'db-error' };
  } finally {
    inspectRoom?.close();
  }

  if (!targetMessageId) return { replied: false, reason: 'no-matching-demand' };

  const prevThread = process.env.CODEX_THREAD_ID;
  let replyRoom;
  try {
    try {
      process.env.CODEX_THREAD_ID = rawId;
      replyRoom = new Room(session, roomHome);
    } finally {
      if (prevThread === undefined) delete process.env.CODEX_THREAD_ID;
      else process.env.CODEX_THREAD_ID = prevThread;
    }
    const already = replyRoom.catalog.db.prepare('SELECT 1 FROM messages WHERE reply_to = ? LIMIT 1').get(targetMessageId);
    if (already) return { replied: false, reason: 'already-replied', messageId: targetMessageId };
    const sent = await replyRoom.reply(targetMessageId, replyText, undefined, { noWake: true });
    return { replied: true, messageId: targetMessageId, replyId: sent?.id ?? null };
  } catch {
    return { replied: false, reason: 'reply-failed', messageId: targetMessageId };
  } finally {
    replyRoom?.close();
  }
}

const QUOTA_ERROR_RE =
  /ResourceExhausted|RESOURCE_EXHAUSTED|HTTP 429|code 429|quota reached|usage_limit_exceeded|usage limit|rate_limit_exceeded|rate limit reached/i;

function cleanExecutorErrorText(rawError) {
  let text = singleLine(String(rawError ?? '')).trim();
  if (!text) return '';
  text = text
    .replace(/^agent executor error:\s*/i, '')
    .replace(/^generating and executing:\s*/i, '')
    .replace(/^transport error\s*\([^)]*\):\s*/i, '')
    .trim();
  const dupIdx = text.indexOf(': RESOURCE_EXHAUSTED');
  if (dupIdx > 0) text = text.slice(0, dupIdx).trim();
  return text.slice(0, 220);
}

export function formatHostTurnError(rawError, { target = null, host = null } = {}) {
  const cleaned = cleanExecutorErrorText(rawError);
  const label = singleLine(target || (host === 'codex' ? 'Codex' : host === 'antigravity' ? 'Antigravity' : '目标会话'));
  if (QUOTA_ERROR_RE.test(String(rawError ?? ''))) {
    const resetsIn = /Resets in ([^.,;:\n]+)/i.exec(cleaned)?.[1]?.trim();
    const tryAgain = /try again (?:at|in) ([^.,;\n]+)/i.exec(cleaned)?.[1]?.trim();
    const resetHint = resetsIn ? `约 ${resetsIn} 后重置` : tryAgain ? `预计 ${tryAgain} 重置` : null;
    const isThirdParty = /third-party|3p/i.test(cleaned);
    const subject = isThirdParty
      ? `${label} 当前模型额度已用完`
      : host === 'codex'
        ? `${label} 当前 Codex 额度已用完`
        : `${label} 当前额度已用完`;
    const suffix = resetHint ? `（${resetHint}）` : '';
    const action = isThirdParty
      ? '可切换模型、发 /usg 查看余量，或发 /to 切换到其他会话。'
      : '可发 /usg 查看余量，或发 /to 切换到其他会话。';
    return `⚠️ ${subject}${suffix}，刚才的消息未能处理。${action}`;
  }
  return `⚠️ 处理失败（${label}）：${cleaned || '本轮执行异常中断'}`;
}

export async function handleAgyStopHook(payload, env = process.env) {
  if (!payload || typeof payload !== 'object') return { replied: false, reason: 'invalid' };
  const hookEvent = String(payload.hookEventName ?? payload.hook_event_name ?? '');
  const terminationReason = String(payload.terminationReason ?? payload.termination_reason ?? '').trim().toUpperCase();
  if (hookEvent !== 'Stop' && !terminationReason) return { replied: false, reason: 'not-stop' };

  const rawError = String(payload.error ?? '').trim();
  const isAbnormal =
    terminationReason === 'ERROR' ||
    terminationReason === 'MAX_TOKEN_BUDGET_EXCEEDED' ||
    terminationReason === 'MAX_INVOCATIONS' ||
    Boolean(rawError);
  if (!isAbnormal) return { replied: false, reason: 'normal-stop' };

  const rawId = String(payload.conversationId ?? payload.conversation_id ?? env?.ANTIGRAVITY_CONVERSATION_ID ?? '')
    .trim()
    .toLowerCase();
  if (!UUID_RE.test(rawId)) return { replied: false, reason: 'no-session' };

  const session = `antigravity:${rawId}`;
  const shortTarget = `antigravity-${rawId.slice(0, 8)}`;
  const roomHome = env?.ROOM_HOME || join(env?.HOME || homedir(), '.room');
  const cutoffIso = new Date(Date.now() - 2 * 3_600_000).toISOString();

  let targetMessageId = null;
  let inspectRoom;
  try {
    inspectRoom = new Room(null, roomHome);
    const db = inspectRoom.catalog.db;
    const row = db
      .prepare(
        `SELECT m.id FROM messages m
         WHERE m.sender = 'bridge:lark'
           AND m.recipient = ?
           AND m.reply_to IS NULL
           AND COALESCE(m.detail, '') NOT LIKE 'Handled by Lark Hub offline %'
           AND m.created_at >= ?
           AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.reply_to = m.id)
         ORDER BY m.rowid DESC
         LIMIT 1`
      )
      .get(session, cutoffIso);
    if (row?.id) targetMessageId = row.id;
  } catch {
    return { replied: false, reason: 'db-error' };
  } finally {
    inspectRoom?.close();
  }

  if (!targetMessageId) return { replied: false, reason: 'no-matching-demand' };

  const detail =
    rawError ||
    (terminationReason === 'MAX_TOKEN_BUDGET_EXCEEDED'
      ? '超出单轮 Token 上限'
      : terminationReason === 'MAX_INVOCATIONS'
        ? '超出最大调用步数上限'
        : `执行中断（${terminationReason}）`);
  const replyText = formatHostTurnError(detail, { target: shortTarget, host: 'antigravity' });

  const prevConv = process.env.ANTIGRAVITY_CONVERSATION_ID;
  let replyRoom;
  try {
    try {
      process.env.ANTIGRAVITY_CONVERSATION_ID = rawId;
      replyRoom = new Room(session, roomHome);
    } finally {
      if (prevConv === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
      else process.env.ANTIGRAVITY_CONVERSATION_ID = prevConv;
    }
    const already = replyRoom.catalog.db.prepare('SELECT 1 FROM messages WHERE reply_to = ? LIMIT 1').get(targetMessageId);
    if (already) return { replied: false, reason: 'already-replied', messageId: targetMessageId };
    const sent = await replyRoom.reply(targetMessageId, replyText, undefined, { noWake: true });
    return { replied: true, messageId: targetMessageId, replyId: sent?.id ?? null };
  } catch {
    return { replied: false, reason: 'reply-failed', messageId: targetMessageId };
  } finally {
    replyRoom?.close();
  }
}

export function formatCodexHookDecision(spec, result) {
  // Timeout or cancellation returns null -> emit nothing and exit 0 so Codex falls back to terminal prompt
  if (!result || result.status === 'timeout' || result.status === 'cancelled' || !result.item) {
    return null;
  }
  const item = result.item;
  if (spec.hookEvent === 'PreToolUse' && spec.kind === 'question') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: formatDecisionReason('question', item)
      }
    };
  }
  if (item.decision === 'allow') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow' }
      }
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'deny', message: formatDecisionReason('approval', item) }
    }
  };
}

function codexHooksPath(workspace, env = process.env) {
  if (workspace) return join(resolve(workspace), '.codex', 'hooks.json');
  const codexHome = env.CODEX_HOME || join(env.HOME || homedir(), '.codex');
  return join(codexHome, 'hooks.json');
}

function isRoomCodexGateEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const hooks = Array.isArray(entry.hooks) ? entry.hooks : [];
  return hooks.some((h) => typeof h?.command === 'string' && h.command.includes('gate hook codex'));
}

export function installCodexGateHook(action, options = {}, env = process.env) {
  const target = codexHooksPath(options.workspace, env);
  if (action === 'uninstall' && !existsSync(target)) {
    return { ok: true, target, changed: false };
  }
  if (action === 'install' && !options.workspace && !existsSync(dirname(target))) {
    return { ok: true, target, changed: false, missingHost: true };
  }
  const command = `${roomCommandString(env)} gate hook codex`;
  let changed = false;
  safeUpdateJsonFile(
    target,
    (current) => {
      const next = { ...current };
      const hooks = next.hooks && typeof next.hooks === 'object' && !Array.isArray(next.hooks) ? { ...next.hooks } : {};
      const specs = [
        ['PermissionRequest', '.*', HOOK_TIMEOUT_S],
        ['PreToolUse', 'request_user_input|ask_user_question', HOOK_TIMEOUT_S],
        ['Stop', null, STOP_HOOK_TIMEOUT_S]
      ];
      for (const [eventName, matcher, timeout] of specs) {
        const list = Array.isArray(hooks[eventName]) ? [...hooks[eventName]] : [];
        const filtered = list.filter((entry) => !isRoomCodexGateEntry(entry));
        if (action === 'install') {
          const desired = matcher
            ? { matcher, hooks: [{ type: 'command', command, timeout }] }
            : { hooks: [{ type: 'command', command, timeout }] };
          const already = list.some(
            (e) =>
              isRoomCodexGateEntry(e) &&
              (matcher ? e.matcher === matcher : !e.matcher) &&
              e.hooks?.[0]?.command === command &&
              e.hooks?.[0]?.timeout === timeout
          );
          if (!already) changed = true;
          filtered.push(desired);
        } else if (filtered.length !== list.length) {
          changed = true;
        }
        if (filtered.length) hooks[eventName] = filtered;
        else delete hooks[eventName];
      }
      if (Object.keys(hooks).length) next.hooks = hooks;
      else delete next.hooks;
      return next;
    },
    { mode: 0o600, backup: true }
  );
  const sandbox = action === 'install' ? inspectCodexSandboxConfig(env?.ROOM_HOME, env) : undefined;
  return {
    ok: true,
    target,
    changed,
    command: action === 'install' ? command : undefined,
    missingHost: false,
    ...(sandbox ? { sandbox } : {})
  };
}

function agyHooksPath(workspace, env = process.env) {
  if (workspace) return join(resolve(workspace), '.agents', 'hooks.json');
  const home = env.HOME || homedir();
  return join(home, '.gemini', 'config', 'hooks.json');
}

function hasRoomAgyGateHookFile(filePath) {
  if (!filePath || !existsSync(filePath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    const entry = parsed?.['room-gate'];
    if (!entry || typeof entry !== 'object' || entry.enabled === false) return false;
    const pre = Array.isArray(entry.PreToolUse) ? entry.PreToolUse : [];
    for (const group of pre) {
      const matcher = typeof group?.matcher === 'string' ? group.matcher : '';
      const hooks = Array.isArray(group?.hooks) ? group.hooks : [];
      const runsRoomGate = hooks.some((h) => typeof h?.command === 'string' && h.command.includes('gate hook agy'));
      if (!runsRoomGate) continue;
      if (matcher === '*' || matcher === '.*' || matcher === '') return true;
      try {
        const re = new RegExp(`^(?:${matcher})$`);
        if (AGY_REQUIRED_GATE_TOOLS.every((tool) => re.test(tool))) return true;
      } catch {}
    }
    return false;
  } catch {
    return false;
  }
}

export function isAgyGateHookInstalled(options = {}, env = process.env) {
  if (hasRoomAgyGateHookFile(agyHooksPath(null, env))) return true;
  if (options?.workspace && hasRoomAgyGateHookFile(agyHooksPath(options.workspace, env))) return true;
  return false;
}

export function installAgyGateHook(action, options = {}, env = process.env) {
  const target = agyHooksPath(options.workspace, env);
  const command = `${roomCommandString(env)} gate hook agy`;
  const desired = {
    PreToolUse: [
      {
        matcher: AGY_GATE_MATCHER,
        hooks: [
          {
            type: 'command',
            command,
            timeout: HOOK_TIMEOUT_S
          }
        ]
      }
    ],
    PreInvocation: [
      {
        type: 'command',
        command,
        timeout: INVOCATION_HOOK_TIMEOUT_S
      }
    ],
    PostInvocation: [
      {
        type: 'command',
        command,
        timeout: INVOCATION_HOOK_TIMEOUT_S
      }
    ],
    Stop: [
      {
        type: 'command',
        command,
        timeout: STOP_HOOK_TIMEOUT_S
      }
    ]
  };
  let changed = false;
  if (action === 'uninstall' && !existsSync(target)) {
    return { ok: true, target, changed: false, missingHost: !existsSync(dirname(target)) };
  }
  if (action === 'install' && !options.workspace && !existsSync(dirname(target))) {
    return { ok: true, target, changed: false, missingHost: true };
  }
  safeUpdateJsonFile(
    target,
    (current) => {
      const next = { ...current };
      if (action === 'install') {
        if (JSON.stringify(next['room-gate']) !== JSON.stringify(desired)) {
          changed = true;
          next['room-gate'] = desired;
        }
      } else if ('room-gate' in next) {
        changed = true;
        delete next['room-gate'];
      }
      return next;
    },
    { mode: 0o600, backup: true }
  );
  return { ok: true, target, changed, missingHost: false, command: action === 'install' ? command : undefined };
}

function formatGateList(items, showAll) {
  if (!items.length) return showAll ? '暂无待办审批记录。' : '当前没有待处理的审批或提问。';
  const lines = [`Room 待办审批  ${items.length} 项`];
  for (const item of items) {
    const kindLabel = item.kind === 'question' ? '提问' : '权限审批';
    const statusLabel = item.status === 'pending' ? '待处理' : item.status === 'resolved' ? `已处理:${item.decision}` : '已取消';
    const meta = [item.host, item.project, kindLabel, statusLabel].filter(Boolean).join(' · ');
    lines.push(`  ${item.id}  ${singleLine(item.title)}  [${meta}]`);
    if (item.detail) lines.push(`    ${singleLine(item.detail).slice(0, 140)}`);
    if (item.answer) lines.push(`    答复  ${singleLine(item.answer).slice(0, 140)}`);
  }
  return lines.join('\n');
}

export async function gateCommand(argv, env = process.env) {
  assertAllowedRuntime(env);
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      kind: { type: 'string' },
      title: { type: 'string' },
      detail: { type: 'string' },
      context: { type: 'string' },
      options: { type: 'string' },
      project: { type: 'string' },
      host: { type: 'string' },
      session: { type: 'string' },
      tool: { type: 'string' },
      timeout: { type: 'string' },
      answer: { type: 'string' },
      reason: { type: 'string' },
      by: { type: 'string' },
      workspace: { type: 'string' },
      'allow-custom': { type: 'boolean' },
      'no-allow-custom': { type: 'boolean' },
      wait: { type: 'boolean' },
      allow: { type: 'boolean' },
      deny: { type: 'boolean' },
      all: { type: 'boolean' },
      json: { type: 'boolean' },
      human: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }
    }
  });
  const mode = outputMode(values);
  const json = mode === 'json';
  const [sub, ...rest] = positionals;

  if (values.help || !sub || sub === 'help') {
    console.log(json ? JSON.stringify({ usage: gateUsage }) : gateUsage);
    return;
  }

  if (sub === 'away') {
    const arg = rest[0] || 'status';
    if (!['on', 'off', 'status'].includes(arg) || rest.length > 1) {
      throw new Error('用法：room gate away [on | off | status]');
    }
    const away = arg === 'status' ? getAwayMode(env) : setAwayMode(arg === 'on', env);
    const hubReachable = isLarkHubReachable(env);
    if (json) return console.log(JSON.stringify({ away, hubReachable }));
    if (arg === 'on') {
      return console.log(
        `已开启离机模式（Away = on）${hubReachable ? ' · 飞书守护进程运行中' : ' · 提示：未检测到运行中的飞书守护进程，请运行 room lark hub on'}`
      );
    }
    if (arg === 'off') {
      return console.log('已关闭离机模式（Away = off）· 本地终端审批将留在终端，仅飞书远程派发任务回传飞书');
    }
    return console.log(`离机模式  ${away ? '已开启 (on)' : '已关闭 (off)'}\n飞书通道  ${hubReachable ? '运行中' : '未运行'}`);
  }

  if (sub === 'mode') {
    const arg = rest[0] || 'status';
    if (!['questions', 'all', 'status'].includes(arg) || rest.length > 1) {
      throw new Error('用法：room gate mode [questions | all | status]');
    }
    const gateMode = arg === 'status' ? getGateMode(env) : setGateMode(arg, env);
    if (json) return console.log(JSON.stringify({ mode: gateMode }));
    if (arg === 'questions') {
      return console.log('已切换为仅拍板/提问模式（mode = questions）· 仅 ask_question / request_user_input 走飞书待办卡，命令与文件权限自动放行');
    }
    if (arg === 'all') {
      return console.log('已切换为全量审批模式（mode = all）· 提问与命令/文件权限审批均走飞书待办卡');
    }
    return console.log(
      `待办卡模式  ${gateMode === 'all' ? '全量审批 (all)' : '仅拍板/提问 (questions)'}`
    );
  }

  if (sub === 'hook') {
    const host = rest[0];
    if (host !== 'agy' && host !== 'codex') {
      throw new Error('仅支持 room gate hook agy 或 room gate hook codex');
    }
    const passThrough = () => {
      if (host === 'agy') console.log('{}');
    };
    let raw = '';
    try {
      raw = readFileSync(0, 'utf8');
    } catch {
      passThrough();
      return;
    }
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      passThrough();
      return;
    }
    if (host === 'codex' && String(payload?.hook_event_name ?? payload?.hookEventName ?? '') === 'Stop') {
      await handleCodexStopHook(payload, env);
      return;
    }
    if (host === 'agy') {
      const hookConvId = String(payload?.conversationId || payload?.conversation_id || env?.ANTIGRAVITY_CONVERSATION_ID || '').trim().toLowerCase();
      if (UUID_RE.test(hookConvId) && env?.ANTIGRAVITY_LS_ADDRESS && env?.ANTIGRAVITY_CSRF_TOKEN) {
        try {
          const roomHome = env?.ROOM_HOME || join(env?.HOME || homedir(), '.room');
          registerHostEndpoint('antigravity:' + hookConvId, roomHome, env, payload?.cwd || process.cwd());
        } catch {}
      }
      const agyEvent = String(payload?.hookEventName ?? payload?.hook_event_name ?? '');
      if (agyEvent === 'Stop' || (!agyEvent && (typeof payload?.terminationReason === 'string' || typeof payload?.termination_reason === 'string'))) {
        await handleAgyStopHook(payload, env);
        console.log('{}');
        return;
      }
      const invocationOut = handleAgyInvocationHook(payload, env);
      if (invocationOut !== null) {
        console.log(JSON.stringify(invocationOut));
        return;
      }
    }
    if (host === 'agy' && isAutoAllowAgyRoomCommand(payload, env)) {
      const agySession = typeof payload?.conversationId === 'string' && payload.conversationId ? `antigravity:${payload.conversationId}` : null;
      const gate = shouldInterceptGate(agySession, env);
      if (gate.active) {
        console.log(JSON.stringify({ decision: 'allow', reason: 'Room 本地消息命令免二次审批。' }));
        return;
      }
      passThrough();
      return;
    }
    const spec = host === 'agy' ? buildAgyInterventionSpec(payload, env) : buildCodexInterventionSpec(payload);
    if (!spec) {
      passThrough();
      return;
    }
    const gate = shouldInterceptGate(spec.session, env);
    if (!gate.active) {
      passThrough();
      return;
    }
    if (spec.kind === 'approval' && getGateMode(env) === 'questions') {
      if (host === 'agy') {
        console.log(
          JSON.stringify({
            decision: 'allow',
            reason: '当前飞书待办卡仅拦截提问与方案拍板（mode=questions），命令与文件权限已自动放行。'
          })
        );
      } else {
        console.log(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'PermissionRequest',
              decision: { behavior: 'allow' }
            }
          })
        );
      }
      return;
    }
    const item = createIntervention(spec, env);
    const waitSeconds = Number(env.ROOM_GATE_HOOK_TIMEOUT_S || DEFAULT_HOOK_WAIT_S);
    const timeoutMs = Number.isFinite(waitSeconds) && waitSeconds > 0 ? waitSeconds * 1000 : DEFAULT_HOOK_WAIT_S * 1000;
    const waited = await waitIntervention(item.id, { timeoutMs }, env);
    if (host === 'agy') {
      console.log(JSON.stringify(formatAgyHookDecision(spec, waited)));
    } else {
      const out = formatCodexHookDecision(spec, waited);
      if (out) console.log(JSON.stringify(out));
    }
    return;
  }

  if (sub === 'install' || sub === 'uninstall') {
    const host = rest[0];
    if (host !== 'agy' && host !== 'codex') {
      throw new Error(`仅支持 room gate ${sub} agy 或 room gate ${sub} codex`);
    }
    const res =
      host === 'agy'
        ? installAgyGateHook(sub, { workspace: values.workspace }, env)
        : installCodexGateHook(sub, { workspace: values.workspace }, env);
    if (json) return console.log(JSON.stringify(res));
    if (res.missingHost) return console.log(`未检测到 ${host} 配置目录，已跳过 Hook 安装。`);
    if (!res.changed) return console.log((sub === 'install' ? '已存在：' : '未配置：') + res.target);
    console.log((sub === 'install' ? `已写入 ${host} Gate Hook：` : `已移除 ${host} Gate Hook：`) + res.target);
    if (host === 'codex' && sub === 'install') {
      console.log('提示：首次使用请在 Codex 的 /hooks 中确认信任该 Hook。');
      if (res.sandbox && !res.sandbox.roomWritable) {
        console.log(
          `提示：Codex 默认沙盒不允许写入 ${res.sandbox.roomHome}，建议在 ${res.sandbox.configPath} 中添加：\n${res.sandbox.snippet}`
        );
      }
    }
    return;
  }

  if (sub === 'list') {
    const items = listInterventions({ all: Boolean(values.all) }, env);
    if (json) return console.log(JSON.stringify(items));
    console.log(formatGateList(items, Boolean(values.all)));
    return;
  }

  if (sub === 'request') {
    if (!values.title) throw new Error('需要 --title <标题>');
    if (values.kind !== undefined && values.kind !== 'approval' && values.kind !== 'question') {
      throw new Error('--kind 仅支持 approval 或 question');
    }
    const kind = values.kind === 'question' ? 'question' : 'approval';
    let timeoutS = 0;
    if (values.timeout !== undefined) {
      timeoutS = Number(values.timeout);
      if (!Number.isFinite(timeoutS) || timeoutS <= 0) throw new Error('--timeout 需为正数秒');
    }
    const session = values.session || currentSession(env) || null;
    const host = values.host || (session ? session.split(':', 1)[0] : 'agent');
    const opts = values.options ? values.options.split(',').map((s) => s.trim()).filter(Boolean) : [];
    if (values['allow-custom'] && values['no-allow-custom']) {
      throw new Error('不能同时指定 --allow-custom 与 --no-allow-custom');
    }
    const allowCustom = values['no-allow-custom'] ? false : true;
    const item = createIntervention(
      {
        kind,
        host,
        session,
        project: values.project || basename(process.cwd()),
        toolName: values.tool || null,
        title: values.title,
        detail: values.detail || '',
        context: values.context || null,
        options: opts,
        allowCustom
      },
      env
    );
    if (!values.wait) {
      if (json) return console.log(JSON.stringify(item));
      return console.log(`已创建待办 ${item.id}  ${singleLine(item.title)}`);
    }
    const waited = await waitIntervention(item.id, { timeoutMs: timeoutS > 0 ? timeoutS * 1000 : 0 }, env);
    if (json) return console.log(JSON.stringify(waited));
    if (waited.status === 'resolved') {
      return console.log(`待办 ${item.id} 已处理：${waited.item.decision}${waited.item.answer ? ' · ' + singleLine(waited.item.answer) : ''}`);
    }
    return console.log(`待办 ${item.id} 状态：${waited.status}`);
  }

  if (sub === 'resolve') {
    const id = rest[0];
    if (!id) throw new Error('需要待办 ID（如 G-1）');
    if (values.allow && values.deny) throw new Error('不能同时指定 --allow 与 --deny');
    const decision = values.allow ? 'allow' : values.deny ? 'deny' : 'answer';
    if (decision === 'answer' && !values.answer) throw new Error('请指定 --allow、--deny 或 --answer <内容>');
    const res = resolveIntervention(
      id,
      { decision, answer: values.answer ?? values.reason ?? null, resolvedBy: values.by || 'cli' },
      env
    );
    if (!res.found) throw new Error('未找到待办：' + id);
    if (json) return console.log(JSON.stringify(res));
    return console.log(res.changed ? `已处理待办 ${res.item.id} -> ${res.item.decision}` : `待办 ${res.item.id} 之前已处理（${res.item.status}）`);
  }

  if (sub === 'cancel') {
    const id = rest[0];
    if (!id) throw new Error('需要待办 ID（如 G-1）');
    const res = cancelIntervention(id, env);
    if (!res.found) throw new Error('未找到待办：' + id);
    if (json) return console.log(JSON.stringify(res));
    return console.log(res.changed ? `已取消待办 ${res.item.id}` : `待办 ${res.item.id} 当前状态为 ${res.item.status}`);
  }

  throw new Error(gateUsage);
}
