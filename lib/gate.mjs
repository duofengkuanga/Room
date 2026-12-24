import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { safeUpdateJsonFile } from './fs-store.mjs';
import { assertAllowedRuntime, currentSession } from './identity.mjs';
import { Room } from './room.mjs';
import { transaction } from './sqlite.mjs';
import { outputMode, singleLine } from './terminal-output.mjs';

const DEFAULT_HOOK_WAIT_S = 86_000;
const HOOK_TIMEOUT_S = 86_400;
const POLL_INTERVAL_MS = 350;
const roomCliEntry = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));

export const gateUsage = [
  '用法  room gate <子命令> [选项]',
  '',
  '  list [--all] [--json | --human]',
  '  request --kind approval|question --title <标题> [--detail <详情>] [--options <A,B>] [--allow-custom] [--project <项目>] [--host <宿主>] [--wait] [--timeout <秒>]',
  '  resolve <G-id> (--allow | --deny | --answer <内容>) [--reason <说明>] [--by <操作人>]',
  '  cancel <G-id>',
  '  hook agy',
  '  install agy [--workspace <目录>]',
  '  uninstall agy [--workspace <目录>]'
].join('\n');

function roomCommandString(env = process.env) {
  const standalone =
    Boolean(process.versions.bun && env.ROOM_STANDALONE === '1') &&
    basename(process.execPath).toLowerCase() !== 'bun';
  const parts = standalone ? [process.execPath] : [process.execPath, roomCliEntry];
  return parts.map((p) => (/\s/.test(p) ? JSON.stringify(p) : p)).join(' ');
}

function withGateDb(env, fn) {
  const room = new Room(null, env?.ROOM_HOME);
  try {
    const db = room.catalog.db;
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
    `);
    return fn(db);
  } finally {
    room.close();
  }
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

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function createIntervention(input, env = process.env, now = Date.now()) {
  const kind = input.kind === 'question' ? 'question' : 'approval';
  const host = singleLine(input.host || 'unknown') || 'unknown';
  const title = singleLine(input.title || (kind === 'question' ? '需要你的确认' : '权限审批请求'));
  const detail = String(input.detail ?? '');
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
  const allowCustom = input.allowCustom === undefined ? kind === 'question' : Boolean(input.allowCustom);
  return withGateDb(env, (db) =>
    transaction(db, () => {
      const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM room_interventions').get();
      const seq = Number(row?.max_seq ?? 0) + 1;
      const id = `G-${seq}`;
      db.prepare(
        `INSERT INTO room_interventions(
          id, seq, kind, host, session, project, tool_name, title, detail,
          options_json, allow_custom, status, waiter_pid, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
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
  return withGateDb(env, (db) => {
    const rows = includeAll
      ? db.prepare('SELECT * FROM room_interventions ORDER BY seq ASC').all()
      : db.prepare("SELECT * FROM room_interventions WHERE status = 'pending' ORDER BY seq ASC").all();
    return rows.map(hydrate);
  });
}

export function setWaiterPid(id, pid, env = process.env) {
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
  setWaiterPid(norm, process.pid, env);
  try {
    for (;;) {
      const item = getIntervention(norm, env);
      if (!item) return { status: 'missing', item: null };
      if (item.status !== 'pending') return { status: item.status, item };
      if (aborted || Date.now() >= deadline) return { status: 'timeout', item };
      await new Promise((resolveTimer) => setTimeout(resolveTimer, pollMs));
    }
  } finally {
    process.off('SIGTERM', onStop);
    try {
      const cur = getIntervention(norm, env);
      if (cur && cur.waiterPid === process.pid) setWaiterPid(norm, null, env);
    } catch {}
  }
}

export function buildAgyInterventionSpec(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const toolCall = payload.toolCall;
  if (!toolCall || typeof toolCall !== 'object') return null;
  const toolName = String(toolCall.name ?? '');
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : '';
  const project = cwd ? basename(cwd) : null;
  const session = typeof payload.conversationId === 'string' && payload.conversationId ? `antigravity:${payload.conversationId}` : null;

  if (toolName === 'ask_question') {
    const questions = Array.isArray(args.questions) ? args.questions : [];
    if (questions.length === 1 && questions[0] && typeof questions[0] === 'object') {
      const q = questions[0];
      const qText = String(q.question ?? 'Agent 需要你确认一个问题').trim();
      const opts = Array.isArray(q.options)
        ? q.options.map((opt, idx) => ({ key: String(idx + 1), label: String(opt).trim() })).filter((o) => o.label)
        : [];
      return {
        kind: 'question',
        host: 'agy',
        session,
        project,
        toolName,
        title: qText.slice(0, 120),
        detail: q.is_multi_select ? `${qText}\n（可多选，也可直接引用卡片回复自定义说明）` : qText,
        options: opts,
        allowCustom: true
      };
    }
    const lines = questions.map((q, i) => {
      const opts = Array.isArray(q?.options) ? q.options.map((o, j) => `  ${j + 1}. ${String(o)}`).join('\n') : '';
      return `${i + 1}) ${String(q?.question ?? '')}${opts ? '\n' + opts : ''}`;
    });
    return {
      kind: 'question',
      host: 'agy',
      session,
      project,
      toolName,
      title: `agy 提出 ${questions.length || 1} 个待确认问题`,
      detail: lines.join('\n\n') || '请引用此卡片回复你的决定。',
      options: [],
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
      options: [],
      allowCustom: false
    };
  }

  return null;
}

export function formatAgyHookDecision(spec, result) {
  if (!result || result.status === 'timeout') {
    return {
      decision: 'deny',
      reason: '等待飞书待办审批超过单次钩子等待窗口，该待办仍保留在飞书卡片中；确认后将自动通知继续。'
    };
  }
  const item = result.item;
  if (result.status === 'cancelled' || !item) {
    return { decision: 'deny', reason: '该待办已在飞书或终端取消。' };
  }
  if (spec.kind === 'question') {
    const answerText = item.answer || item.decision || '已确认';
    return {
      decision: 'deny',
      reason: `用户已通过飞书待办审批卡（${item.id}）回复此提问，请直接采用该答复继续执行，勿再重复向终端提问。\n用户答复：${answerText}`
    };
  }
  if (item.decision === 'allow') {
    return {
      decision: 'allow',
      reason: item.answer ? `已在飞书审批通过（${item.id}）：${item.answer}` : `已在飞书审批通过（${item.id}）。`
    };
  }
  return {
    decision: 'deny',
    reason: item.answer ? `用户在飞书拒绝了该操作（${item.id}）：${item.answer}` : `用户在飞书拒绝了该操作（${item.id}）。`
  };
}

function agyHooksPath(workspace, env = process.env) {
  if (workspace) return join(resolve(workspace), '.agents', 'hooks.json');
  const home = env.HOME || homedir();
  return join(home, '.gemini', 'config', 'hooks.json');
}

export function installAgyGateHook(action, options = {}, env = process.env) {
  const target = agyHooksPath(options.workspace, env);
  const command = `${roomCommandString(env)} gate hook agy`;
  const desired = {
    PreToolUse: [
      {
        matcher: 'run_command|ask_question',
        hooks: [
          {
            type: 'command',
            command,
            timeout: HOOK_TIMEOUT_S
          }
        ]
      }
    ]
  };
  let changed = false;
  if (action === 'uninstall' && !existsSync(target)) {
    return { ok: true, target, changed: false };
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
  return { ok: true, target, changed, command: action === 'install' ? command : undefined };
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

  if (sub === 'hook') {
    if (rest[0] !== 'agy') throw new Error('目前仅支持 room gate hook agy（Codex 对接见 docs/lark-gate-codex.md）');
    let raw = '';
    try {
      raw = readFileSync(0, 'utf8');
    } catch {
      console.log('{}');
      return;
    }
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      console.log('{}');
      return;
    }
    const spec = buildAgyInterventionSpec(payload);
    if (!spec) {
      console.log('{}');
      return;
    }
    const item = createIntervention(spec, env);
    const waitSeconds = Number(env.ROOM_GATE_HOOK_TIMEOUT_S || DEFAULT_HOOK_WAIT_S);
    const timeoutMs = Number.isFinite(waitSeconds) && waitSeconds > 0 ? waitSeconds * 1000 : DEFAULT_HOOK_WAIT_S * 1000;
    const waited = await waitIntervention(item.id, { timeoutMs }, env);
    console.log(JSON.stringify(formatAgyHookDecision(spec, waited)));
    return;
  }

  if (sub === 'install' || sub === 'uninstall') {
    if (rest[0] !== 'agy') throw new Error(`目前仅支持 room gate ${sub} agy`);
    const res = installAgyGateHook(sub, { workspace: values.workspace }, env);
    if (json) return console.log(JSON.stringify(res));
    if (!res.changed) return console.log((sub === 'install' ? '已存在：' : '未配置：') + res.target);
    console.log((sub === 'install' ? '已写入 agy Gate Hook：' : '已移除 agy Gate Hook：') + res.target);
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
    const kind = values.kind === 'question' ? 'question' : 'approval';
    const session = values.session || currentSession(env) || null;
    const host = values.host || (session ? session.split(':', 1)[0] : 'agent');
    const opts = values.options ? values.options.split(',').map((s) => s.trim()).filter(Boolean) : [];
    const item = createIntervention(
      {
        kind,
        host,
        session,
        project: values.project || basename(process.cwd()),
        toolName: values.tool || null,
        title: values.title,
        detail: values.detail || '',
        options: opts,
        allowCustom: values['allow-custom']
      },
      env
    );
    if (!values.wait) {
      if (json) return console.log(JSON.stringify(item));
      return console.log(`已创建待办 ${item.id}  ${singleLine(item.title)}`);
    }
    const timeoutS = values.timeout !== undefined ? Number(values.timeout) : 0;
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
