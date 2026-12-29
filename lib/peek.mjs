import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  antigravityTranscriptPath,
  cleanAgyUserContent
} from './agy-transcript.mjs';
import {
  codexActiveTurnId,
  codexQueueHoldReason,
  findCodexRolloutPath,
  listCodexRolloutFiles
} from './codex-rollout.mjs';
import { assertAllowedHost, assertAllowedRuntime } from './identity.mjs';
import { Room } from './room.mjs';
import { outputMode, quotedBody, singleLine } from './terminal-output.mjs';

const UUID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const MAX_TAIL_BYTES = 1024 * 1024;

export const peekUsage = [
  '用法  room peek <会话地址|别名|短ID> [--turns N] [--json | --human]',
  '',
  '只读查看本机 Antigravity / Codex / Pi 会话最近几轮对话、工具调用与当前状态，不会唤醒或打断对方。'
].join('\n');

function readTailLines(filePath, maxBytes = MAX_TAIL_BYTES) {
  let fd;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid() || st.size <= 0) return [];
    const readSize = Math.min(st.size, maxBytes);
    const start = st.size - readSize;
    const buf = Buffer.allocUnsafe(readSize);
    let offset = 0;
    while (offset < readSize) {
      const n = readSync(fd, buf, offset, readSize - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    let text = buf.toString('utf8', 0, offset);
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : text;
    }
    return text.split('\n').filter((line) => line.trim().startsWith('{'));
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function briefToolInput(input) {
  let val = input;
  if (typeof val === 'string') {
    try {
      val = JSON.parse(val);
    } catch {
      return singleLine(val).slice(0, 140);
    }
  }
  if (!val || typeof val !== 'object') return '';
  for (const key of ['CommandLine', 'command', 'cmd', 'Path', 'file_path', 'path', 'pattern', 'url', 'query', 'prompt']) {
    const v = val[key];
    if (typeof v === 'string' && v.trim()) return singleLine(v).slice(0, 140);
    if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return singleLine(v.join(' ')).slice(0, 140);
  }
  return singleLine(JSON.stringify(val)).slice(0, 140);
}

function partsText(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const part of content) {
    if (typeof part === 'string') out.push(part);
    else if (part && typeof part === 'object' && typeof part.text === 'string') {
      if (!part.type || ['text', 'input_text', 'output_text'].includes(String(part.type))) out.push(part.text);
    }
  }
  return out;
}

const INJECTED_RE = /^\s*(<(environment_context|user_instructions|system-reminder|permissions|INSTRUCTIONS)|# AGENTS\.md instructions for )/;

function parseCodexEntries(lines) {
  const out = [];
  for (const line of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const p = row?.payload;
    if (row?.type !== 'response_item' || !p || typeof p !== 'object') continue;
    if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
      for (const t of partsText(p.content)) {
        if (!INJECTED_RE.test(t) && t.trim()) out.push({ role: p.role, text: t.trim() });
      }
    } else if (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call') {
      const detail = briefToolInput(p.arguments ?? p.input ?? p.action);
      out.push({ role: 'tool', text: `${p.name || p.type}${detail ? ' ' + detail : ''}` });
    } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
      const text = typeof p.output === 'string' ? p.output : typeof p.output?.content === 'string' ? p.output.content : JSON.stringify(p.output ?? '');
      if (text.trim()) out.push({ role: 'result', text: singleLine(text).slice(0, 200) });
    }
  }
  return out;
}

function parseAgyEntries(lines) {
  const out = [];
  for (const line of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || typeof row !== 'object') continue;
    if (row.source === 'USER_EXPLICIT' || row.type === 'USER_INPUT') {
      const text = cleanAgyUserContent(row.content);
      if (text) out.push({ role: 'user', text });
    } else if (row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE') {
      if (typeof row.content === 'string' && row.content.trim()) {
        out.push({ role: 'assistant', text: row.content.trim() });
      }
      if (Array.isArray(row.tool_calls)) {
        for (const call of row.tool_calls) {
          if (!call?.name) continue;
          const detail = briefToolInput(call.args);
          out.push({ role: 'tool', text: `${call.name}${detail ? ' ' + detail : ''}` });
        }
      }
    } else if (row.source === 'MODEL' && row.type === 'GENERIC') {
      if (typeof row.exit_code === 'number' && row.exit_code !== 0) {
        out.push({ role: 'error', text: `exit ${row.exit_code}: ${singleLine(String(row.content || '')).slice(0, 160)}` });
      }
    }
  }
  return out;
}

function parsePiEntries(lines) {
  const out = [];
  for (const line of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const msg = row?.message;
    if (row?.type !== 'message' || !msg || typeof msg !== 'object') continue;
    if (msg.role === 'user') {
      for (const t of partsText(msg.content)) {
        if (t.trim()) out.push({ role: 'user', text: t.trim() });
      }
    } else if (msg.role === 'assistant') {
      for (const part of Array.isArray(msg.content) ? msg.content : []) {
        if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          out.push({ role: 'assistant', text: part.text.trim() });
        } else if (part?.type === 'toolCall') {
          const detail = briefToolInput(part.arguments);
          out.push({ role: 'tool', text: `${part.name || 'tool'}${detail ? ' ' + detail : ''}` });
        }
      }
    } else if (msg.role === 'toolResult') {
      const text = partsText(msg.content).join(' ').trim();
      if (text) out.push({ role: msg.isError ? 'error' : 'result', text: singleLine(text).slice(0, 200) });
    }
  }
  return out;
}

function findPiSessionPath(sessionId, env = process.env) {
  const root = join(env?.HOME || homedir(), '.pi', 'agent', 'sessions');
  if (!existsSync(root)) return null;
  const suffix = `_${sessionId.toLowerCase()}.jsonl`;
  try {
    for (const dir of readdirSync(root, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const folder = join(root, dir.name);
      for (const file of readdirSync(folder)) {
        if (file.toLowerCase().endsWith(suffix)) {
          const full = join(folder, file);
          const st = lstatSync(full);
          if (!st.isSymbolicLink() && st.isFile() && st.uid === process.getuid()) return full;
        }
      }
    }
  } catch {}
  return null;
}

function resolvePeekTarget(rawTarget, env = process.env) {
  const input = String(rawTarget || '').trim();
  if (!input) throw new Error('A session address or alias is required.');
  assertAllowedHost(input.split(/[:.-]/, 1)[0] || input);

  // 1. Try Room catalog resolution (handles aliases, full addresses, short IDs)
  let resolved = null;
  let room;
  try {
    room = new Room(null, env?.ROOM_HOME);
    resolved = room.catalog.resolve(input);
  } catch {
    resolved = null;
  } finally {
    room?.close();
  }

  const candidate = resolved || input;
  const agyMatch = /^(?:antigravity|agy)[:\-]([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i.exec(candidate);
  if (agyMatch) {
    const id = agyMatch[1].toLowerCase();
    return { host: 'antigravity', id, address: `antigravity:${id}` };
  }
  const codexMatch = /^codex[:\-]([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i.exec(candidate);
  if (codexMatch) {
    const id = codexMatch[1].toLowerCase();
    return { host: 'codex', id, address: `codex:${id}` };
  }
  const piMatch = /^pi[:\-]([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i.exec(candidate);
  if (piMatch) {
    const id = piMatch[1].toLowerCase();
    return { host: 'pi', id, address: `pi:${id}` };
  }

  // 2. Prefix match for codex-<hex> or antigravity-<hex> / agy-<hex>
  const codexPrefix = /^codex-([\da-f]{4,})$/i.exec(input);
  if (codexPrefix) {
    const prefix = codexPrefix[1].toLowerCase();
    const hits = [...new Set(listCodexRolloutFiles(env).map((f) => f.threadId))].filter((id) => id.startsWith(prefix));
    if (hits.length === 1) return { host: 'codex', id: hits[0], address: `codex:${hits[0]}` };
    if (hits.length > 1) throw new Error(`Ambiguous Codex prefix ${input}: ${hits.slice(0, 5).map((id) => 'codex:' + id).join(', ')}`);
  }

  const agyPrefix = /^(?:antigravity|agy)-([\da-f]{4,})$/i.exec(input);
  if (agyPrefix) {
    const prefix = agyPrefix[1].toLowerCase();
    const brainDir = join(env?.ANTIGRAVITY_CLI_HOME || join(env?.HOME || homedir(), '.gemini', 'antigravity-cli'), 'brain');
    if (existsSync(brainDir)) {
      const hits = readdirSync(brainDir)
        .filter((name) => UUID_RE.test(name) && name.toLowerCase().startsWith(prefix))
        .map((n) => n.toLowerCase());
      if (hits.length === 1) return { host: 'antigravity', id: hits[0], address: `antigravity:${hits[0]}` };
      if (hits.length > 1) throw new Error(`Ambiguous Antigravity prefix ${input}: ${hits.slice(0, 5).map((id) => 'antigravity:' + id).join(', ')}`);
    }
  }

  // 3. Raw UUID fallback: check codex rollout then agy brain
  if (UUID_RE.test(input)) {
    const id = input.toLowerCase();
    if (findCodexRolloutPath(id, env)) return { host: 'codex', id, address: `codex:${id}` };
    if (antigravityTranscriptPath(id, env)) return { host: 'antigravity', id, address: `antigravity:${id}` };
  }

  throw new Error(`未找到可观测的本机会话记录：${input}`);
}

export function peekSession(rawTarget, { turns = 6, env = process.env } = {}) {
  const target = resolvePeekTarget(rawTarget, env);
  const maxEntries = Math.max(1, Math.min(50, Number(turns) || 6)) * 4;
  let path = null;
  let all = [];
  let status = null;
  let holdReason = null;

  if (target.host === 'codex') {
    path = findCodexRolloutPath(target.id, env);
    if (!path) throw new Error(`未找到 Codex 会话记录：${target.address}`);
    all = parseCodexEntries(readTailLines(path));
    status = codexActiveTurnId(target.id, env) !== null ? 'busy' : 'idle';
    holdReason = codexQueueHoldReason(target.id, env);
  } else if (target.host === 'antigravity') {
    path = antigravityTranscriptPath(target.id, env, true);
    if (!path) throw new Error(`未找到 Antigravity 会话记录：${target.address}`);
    const lines = readTailLines(path);
    all = parseAgyEntries(lines);
    const lastLine = lines.at(-1);
    if (lastLine) {
      try {
        const last = JSON.parse(lastLine);
        const hasPendingTool = last?.source === 'MODEL' && last?.type === 'PLANNER_RESPONSE' && Array.isArray(last?.tool_calls) && last.tool_calls.length > 0;
        status = hasPendingTool || last?.status === 'RUNNING' ? 'busy' : 'idle';
      } catch {}
    }
  } else if (target.host === 'pi') {
    path = findPiSessionPath(target.id, env);
    if (!path) throw new Error(`未找到 Pi 会话记录：${target.address}`);
    all = parsePiEntries(readTailLines(path));
  }

  const entries = all.slice(-maxEntries);
  let lastReply = null;
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i].role === 'assistant') {
      lastReply = all[i].text;
      break;
    }
  }
  return {
    address: target.address,
    host: target.host,
    status,
    ...(holdReason ? { holdReason } : {}),
    entries,
    lastReply
  };
}

export function formatPeekHuman(result) {
  const header = [`会话  ${result.address}`, `状态  ${result.status || 'unknown'}${result.holdReason ? `（上一轮中断：${result.holdReason}）` : ''}`];
  if (!result.entries.length) {
    header.push('', '暂无可展示的对话记录。');
    return header.join('\n');
  }
  const roleLabel = {
    user: '用户',
    assistant: '回复',
    tool: '工具',
    result: '结果',
    error: '错误'
  };
  const blocks = [header.join('\n')];
  for (const entry of result.entries) {
    const label = roleLabel[entry.role] || entry.role;
    const text = entry.role === 'assistant' || entry.role === 'user'
      ? entry.text.slice(0, 600) + (entry.text.length > 600 ? '…' : '')
      : singleLine(entry.text).slice(0, 180);
    blocks.push(`\n[${label}]\n${quotedBody(text)}`);
  }
  return blocks.join('\n');
}

export function peekCommand(rawArgs, env = process.env) {
  assertAllowedRuntime(env);
  const { values, positionals } = parseArgs({
    args: rawArgs,
    allowPositionals: true,
    options: {
      turns: { type: 'string' },
      json: { type: 'boolean' },
      human: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }
    }
  });
  const mode = outputMode(values);
  if (values.help || !positionals.length || positionals[0] === 'help') {
    console.log(mode === 'json' ? JSON.stringify({ usage: peekUsage }) : peekUsage);
    return;
  }
  if (positionals.length !== 1) throw new Error(peekUsage);
  const turns = values.turns !== undefined ? Number(values.turns) : 6;
  if (!Number.isSafeInteger(turns) || turns < 1 || turns > 50) {
    throw new Error('--turns must be an integer between 1 and 50.');
  }
  const result = peekSession(positionals[0], { turns, env });
  console.log(mode === 'json' ? JSON.stringify(result) : formatPeekHuman(result));
}
