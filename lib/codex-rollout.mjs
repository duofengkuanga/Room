import { chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

const UUID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const ROLLOUT_NAME_RE = /^rollout-(\d{4}-.+?)-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i;
const MAX_ROLLOUT_FULL_BYTES = 8 * 1024 * 1024;
const ROLLOUT_TAIL_BYTES = 2 * 1024 * 1024;
const LATEST_USER_TAIL_BYTES = 512 * 1024;
const MAX_CONFIG_BYTES = 1024 * 1024;

function parseCodexRolloutName(name) {
  const match = ROLLOUT_NAME_RE.exec(String(name ?? ''));
  return match ? { threadId: match[2].toLowerCase(), address: 'codex:' + match[2].toLowerCase(), timestamp: match[1] } : null;
}

function codexHomeDir(env = process.env) {
  return env?.CODEX_HOME || join(env?.HOME || homedir(), '.codex');
}

function isOwnedRegularFile(filePath) {
  try {
    const st = lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile() && st.uid === process.getuid();
  } catch {
    return false;
  }
}

export function listCodexRolloutFiles(env = process.env) {
  const sessionsDir = join(codexHomeDir(env), 'sessions');
  if (!existsSync(sessionsDir)) return [];
  const results = [];
  const walk = (folder, depth) => {
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const entry of entries) {
      const fullPath = join(folder, entry.name);
      if (entry.isDirectory() && depth < 3 && /^\d{2,4}$/.test(entry.name)) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const parsed = parseCodexRolloutName(entry.name);
        if (!parsed || !isOwnedRegularFile(fullPath)) continue;
        results.push({ ...parsed, path: fullPath });
      }
    }
  };
  walk(sessionsDir, 0);
  return results;
}

const LIFECYCLE_RE = /"type":"event_msg","payload":\{"type":"(task_started|task_complete|turn_aborted)"/g;
const TURN_ID_RE = /"turn_id":"([^"]+)"/;
const ABORT_REASON_RE = /"reason":"([^"]+)"/;
const HOLDING_ABORT_REASONS = new Set(['interrupted', 'budget_limited']);

export function lastCodexLifecycleEvent(threadId, env = process.env) {
  const path = findCodexRolloutPath(threadId, env);
  if (!path) return null;
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.size <= 0) return null;
    const chunkSize = 256 * 1024;
    let end = stat.size;
    let carry = '';
    while (end > 0) {
      const start = Math.max(0, end - chunkSize);
      const len = end - start;
      const buf = Buffer.allocUnsafe(len);
      let readTotal = 0;
      while (readTotal < len) {
        const n = readSync(fd, buf, readTotal, len - readTotal, start + readTotal);
        if (n <= 0) break;
        readTotal += n;
      }
      const text = buf.toString('utf8', 0, readTotal) + carry;
      let last = null;
      for (const m of text.matchAll(LIFECYCLE_RE)) last = m;
      if (last) {
        const lineEnd = text.indexOf('\n', last.index);
        return { type: last[1], line: text.slice(last.index, lineEnd === -1 ? undefined : lineEnd) };
      }
      const firstNewline = text.indexOf('\n');
      carry = firstNewline === -1 ? text : text.slice(0, firstNewline);
      end = start;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function codexActiveTurnId(threadId, env = process.env) {
  const last = lastCodexLifecycleEvent(threadId, env);
  if (!last || last.type !== 'task_started') return null;
  return TURN_ID_RE.exec(last.line)?.[1] ?? '';
}

export function codexQueueHoldReason(threadId, env = process.env) {
  const last = lastCodexLifecycleEvent(threadId, env);
  if (!last || last.type !== 'turn_aborted') return null;
  const reason = ABORT_REASON_RE.exec(last.line)?.[1];
  return reason && HOLDING_ABORT_REASONS.has(reason) ? reason : null;
}

export function findCodexRolloutPath(threadId, env = process.env) {
  const norm = String(threadId ?? '').trim().toLowerCase();
  if (!UUID_RE.test(norm)) return null;
  const sessionsDir = join(codexHomeDir(env), 'sessions');
  if (!existsSync(sessionsDir)) return null;

  let best = null;
  const walk = (folder, depth) => {
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const entry of entries) {
      const fullPath = join(folder, entry.name);
      if (entry.isDirectory() && depth < 3 && /^\d{2,4}$/.test(entry.name)) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const parsed = parseCodexRolloutName(entry.name);
        if (!parsed || parsed.threadId !== norm) continue;
        if (!isOwnedRegularFile(fullPath)) continue;
        if (!best || parsed.timestamp.localeCompare(best.timestamp) > 0) {
          best = { path: fullPath, timestamp: parsed.timestamp };
        }
      }
    }
  };
  walk(sessionsDir, 0);
  return best?.path ?? null;
}

export function readCodexRolloutCwd(filePath, threadId) {
  if (!filePath || typeof filePath !== 'string') return null;
  const norm = String(threadId ?? '').trim().toLowerCase();
  let fd;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid()) return null;
    const buffer = Buffer.allocUnsafe(Math.min(stat.size + 1, 1024 * 1024));
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, Math.min(8192, buffer.length - size));
      const end = buffer.subarray(size, size + count).indexOf(10);
      if (end !== -1 || count === 0) {
        const { type, payload } = JSON.parse(buffer.toString('utf8', 0, size + Math.max(end, 0)));
        if (type !== 'session_meta' || typeof payload?.id !== 'string' ||
            (norm && payload.id.toLowerCase() !== norm)) {
          return null;
        }
        const cwd = payload.cwd;
        return typeof cwd === 'string' && isAbsolute(cwd) && !cwd.includes('\0') ? cwd : null;
      }
      size += count;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readTailUtf8(filePath, maxFullBytes, tailBytes) {
  let fd;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.size <= 0) return null;
    if (stat.size <= maxFullBytes) {
      const buf = Buffer.allocUnsafe(stat.size);
      let offset = 0;
      while (offset < stat.size) {
        const n = readSync(fd, buf, offset, stat.size - offset, offset);
        if (n <= 0) break;
        offset += n;
      }
      return buf.toString('utf8', 0, offset);
    }
    const readSize = Math.min(tailBytes, stat.size);
    const start = stat.size - readSize;
    const buf = Buffer.allocUnsafe(readSize);
    let offset = 0;
    while (offset < readSize) {
      const n = readSync(fd, buf, offset, readSize - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    const text = buf.toString('utf8', 0, offset);
    const nl = text.indexOf('\n');
    return nl >= 0 ? text.slice(nl + 1) : text;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function joinContentBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item);
    } else if (item && typeof item === 'object') {
      const t = item.text ?? item.input_text ?? item.output_text;
      if (typeof t === 'string' && t) parts.push(t);
    }
  }
  return parts.join('\n');
}

function extractUserText(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.type === 'response_item' && entry.payload?.type === 'message' && entry.payload?.role === 'user') {
    const text = joinContentBlocks(entry.payload.content ?? entry.payload.text);
    return text || null;
  }
  if (entry.type === 'event_msg' && entry.payload?.type === 'user_message') {
    const text = typeof entry.payload.message === 'string'
      ? entry.payload.message
      : typeof entry.payload.text === 'string'
        ? entry.payload.text
        : joinContentBlocks(entry.payload.content);
    return text || null;
  }
  return null;
}

function extractAssistantText(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.type === 'event_msg' && entry.payload?.type === 'agent_message') {
    const text = typeof entry.payload.message === 'string'
      ? entry.payload.message
      : typeof entry.payload.text === 'string'
        ? entry.payload.text
        : '';
    return text.trim() ? text.trim() : null;
  }
  if (entry.type === 'response_item' && entry.payload?.type === 'message' && entry.payload?.role === 'assistant') {
    const text = joinContentBlocks(entry.payload.content ?? entry.payload.text).trim();
    return text || null;
  }
  if (entry.type === 'item.completed' && entry.item?.type === 'agent_message') {
    const text = typeof entry.item.text === 'string'
      ? entry.item.text.trim()
      : joinContentBlocks(entry.item.content).trim();
    return text || null;
  }
  return null;
}

function extractErrorMessage(raw) {
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (raw && typeof raw === 'object') {
    const msg = typeof raw.message === 'string' ? raw.message.trim() : '';
    const info = typeof raw.codex_error_info === 'string' ? raw.codex_error_info.trim() : '';
    if (msg && info && !msg.toLowerCase().includes(info.toLowerCase())) return `${msg} (${info})`;
    return msg || info || null;
  }
  return null;
}

function extractTurnCompletion(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.type === 'event_msg' && entry.payload?.type === 'task_complete') {
    const msg = typeof entry.payload.last_agent_message === 'string' ? entry.payload.last_agent_message.trim() : '';
    const err = extractErrorMessage(entry.payload.error);
    return {
      text: msg || null,
      error: err,
      errorCode: typeof entry.payload.error?.codex_error_info === 'string' ? entry.payload.error.codex_error_info : null,
      timestamp: parseTimestampMs(entry.timestamp)
    };
  }
  if (entry.type === 'turn.completed') {
    return { text: null, error: null, errorCode: null, timestamp: parseTimestampMs(entry.timestamp) };
  }
  if (entry.type === 'turn.failed') {
    const err = extractErrorMessage(entry.error ?? entry.message);
    return { text: null, error: err || 'Codex turn failed', errorCode: null, timestamp: parseTimestampMs(entry.timestamp) };
  }
  if (entry.type === 'event_msg' && entry.payload?.type === 'turn_aborted') {
    const err = extractErrorMessage(entry.payload.error ?? entry.payload.reason ?? entry.payload.message);
    return { text: null, error: err || 'Codex turn aborted', errorCode: null, timestamp: parseTimestampMs(entry.timestamp) };
  }
  return null;
}

export function extractCodexRolloutReply(filePath, messageId) {
  const needle = String(messageId ?? '').trim();
  if (!filePath || !needle) return null;
  const raw = readTailUtf8(filePath, MAX_ROLLOUT_FULL_BYTES, ROLLOUT_TAIL_BYTES);
  if (!raw) return null;

  const entries = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {}
  }

  let anchorIndex = -1;
  for (let i = 0; i < entries.length; i++) {
    const userText = extractUserText(entries[i]);
    if (userText && userText.includes(needle)) {
      anchorIndex = i;
    }
  }
  if (anchorIndex < 0) return null;

  let lastAssistantText = null;
  let lastAssistantTs = null;
  let lastErrorText = null;
  let lastErrorTs = null;
  for (let i = anchorIndex + 1; i < entries.length; i++) {
    const entry = entries[i];
    const userText = extractUserText(entry);
    if (userText) {
      if (userText.includes(needle)) {
        // Duplicate user_message/response_item mirror for the same injected message.
        continue;
      }
      if (lastAssistantText) {
        return { text: lastAssistantText, completedAt: lastAssistantTs };
      }
      if (lastErrorText) {
        return { text: null, error: lastErrorText, completedAt: lastErrorTs };
      }
      return null;
    }

    if (entry.type === 'error' || (entry.type === 'event_msg' && entry.payload?.type === 'error')) {
      const err = extractErrorMessage(entry.payload?.error ?? entry.payload?.message ?? entry.error ?? entry.message);
      if (err) {
        lastErrorText = err;
        lastErrorTs = parseTimestampMs(entry.timestamp) ?? lastErrorTs;
      }
      continue;
    }

    const assistantText = extractAssistantText(entry);
    if (assistantText) {
      lastAssistantText = assistantText;
      lastAssistantTs = parseTimestampMs(entry.timestamp) ?? lastAssistantTs;
      continue;
    }

    const completion = extractTurnCompletion(entry);
    if (completion) {
      const finalText = completion.text || lastAssistantText;
      if (finalText) {
        return { text: finalText, completedAt: completion.timestamp ?? lastAssistantTs };
      }
      const finalError = completion.error || lastErrorText;
      if (finalError) {
        return { text: null, error: finalError, errorCode: completion.errorCode || null, completedAt: completion.timestamp ?? lastErrorTs };
      }
      return null;
    }
  }
  return null;
}

export function extractLatestCodexTurnUserText(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  const raw = readTailUtf8(filePath, LATEST_USER_TAIL_BYTES, LATEST_USER_TAIL_BYTES);
  if (!raw) return null;

  let latest = null;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const text = extractUserText(JSON.parse(trimmed));
      if (text) latest = text;
    } catch {}
  }
  return latest;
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

function canonicalPath(rawPath, env = process.env) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const home = resolve(env?.HOME || homedir());
  let expanded = rawPath.trim();
  if (expanded === '~') expanded = home;
  else if (expanded.startsWith('~/')) expanded = join(home, expanded.slice(2));
  if (!isAbsolute(expanded)) return null;
  const resolved = realpathClosest(resolve(expanded));
  if (resolved === '/private/tmp' || resolved.startsWith('/private/tmp/')) return resolved.slice('/private'.length);
  if (resolved === '/private/var' || resolved.startsWith('/private/var/')) return resolved.slice('/private'.length);
  return resolved;
}

function isPathUnder(target, root) {
  if (!target || !root) return false;
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
}

function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlStringValue(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return null;
}

function parseTomlStringArray(raw) {
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  const inner = raw.slice(start + 1, end);
  const items = [];
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      let escaped = false;
      while (j < inner.length) {
        const cur = inner[j];
        if (quote === '"' && escaped) escaped = false;
        else if (quote === '"' && cur === '\\') escaped = true;
        else if (cur === quote) break;
        j++;
      }
      if (j < inner.length) {
        const parsed = parseTomlStringValue(inner.slice(i, j + 1));
        if (typeof parsed === 'string') items.push(parsed);
        i = j + 1;
        continue;
      }
    }
    i++;
  }
  return items;
}

export function inspectCodexSandboxConfig(roomHome, env = process.env) {
  const codexDir = codexHomeDir(env);
  const configPath = join(codexDir, 'config.toml');
  const codexDirExists = existsSync(codexDir);
  const effectiveRoomHome = roomHome || env?.ROOM_HOME || join(env?.HOME || homedir(), '.room');
  const canonicalRoomHome = canonicalPath(effectiveRoomHome, env) || resolve(effectiveRoomHome);
  const snippet = `[sandbox_workspace_write]\nwritable_roots = [${JSON.stringify(canonicalRoomHome)}]`;

  let configExists = false;
  let mode = 'default';
  let writableRoots = [];

  try {
    const st = lstatSync(configPath);
    if (!st.isSymbolicLink() && st.isFile() && st.uid === process.getuid() && st.size <= MAX_CONFIG_BYTES) {
      configExists = true;
      const lines = readFileSync(configPath, 'utf8').split(/\r?\n/);
      let section = '';
      for (let i = 0; i < lines.length; i++) {
        const clean = stripTomlComment(lines[i]).trim();
        if (!clean) continue;
        const secMatch = /^\[([^\[\]]+)\]$/.exec(clean);
        if (secMatch) {
          section = secMatch[1].trim();
          continue;
        }
        const eqIdx = clean.indexOf('=');
        if (eqIdx <= 0) continue;
        const key = clean.slice(0, eqIdx).trim();
        let val = clean.slice(eqIdx + 1).trim();

        if (!section && key === 'sandbox_mode') {
          const parsed = parseTomlStringValue(val);
          if (parsed) mode = parsed;
        } else if (
          (section === 'sandbox_workspace_write' && key === 'writable_roots') ||
          (!section && key === 'sandbox_workspace_write.writable_roots')
        ) {
          let buf = val;
          while (buf.includes('[') && !buf.includes(']') && i + 1 < lines.length) {
            i++;
            buf += '\n' + stripTomlComment(lines[i]).trim();
          }
          writableRoots = parseTomlStringArray(buf);
        }
      }
    }
  } catch {}

  const normalizedRoots = writableRoots.map((p) => canonicalPath(p, env)).filter(Boolean);
  const roomWritable =
    mode === 'danger-full-access' || normalizedRoots.some((root) => isPathUnder(canonicalRoomHome, root));

  return {
    codexDirExists,
    configPath,
    configExists,
    mode,
    roomHome: canonicalRoomHome,
    writableRoots,
    roomWritable,
    snippet
  };
}

export function ensureCodexRoomWritable(roomHome, env = process.env) {
  const info = inspectCodexSandboxConfig(roomHome, env);
  if (!info.codexDirExists) {
    return { ok: true, changed: false, missingHost: true, ...info };
  }
  if (info.roomWritable) {
    return { ok: true, changed: false, missingHost: false, alreadyWritable: true, ...info };
  }

  let original = '';
  if (existsSync(info.configPath)) {
    const st = lstatSync(info.configPath);
    if (st.isSymbolicLink() || !st.isFile() || st.uid !== process.getuid()) {
      throw new Error('Refusing to update unsafe Codex config.toml: ' + info.configPath);
    }
    original = readFileSync(info.configPath, 'utf8');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = `${info.configPath}.bak.${stamp}`;
    copyFileSync(info.configPath, backup);
    try {
      chmodSync(backup, 0o600);
    } catch {}
  } else {
    mkdirSync(dirname(info.configPath), { recursive: true, mode: 0o700 });
  }

  const nextRoots = [...info.writableRoots, info.roomHome];
  const arrayLiteral = `[${nextRoots.map((r) => JSON.stringify(r)).join(', ')}]`;
  const lines = original ? original.split(/\r?\n/) : [];
  let section = '';
  let sectionLine = -1;
  let rootsStart = -1;
  let rootsEnd = -1;
  let topLevelKey = false;

  for (let i = 0; i < lines.length; i++) {
    const clean = stripTomlComment(lines[i]).trim();
    if (!clean) continue;
    const secMatch = /^\[([^\[\]]+)\]$/.exec(clean);
    if (secMatch) {
      section = secMatch[1].trim();
      if (section === 'sandbox_workspace_write' && sectionLine < 0) sectionLine = i;
      continue;
    }
    const eqIdx = clean.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = clean.slice(0, eqIdx).trim();
    const val = clean.slice(eqIdx + 1).trim();
    if ((section === 'sandbox_workspace_write' && key === 'writable_roots') ||
        (!section && key === 'sandbox_workspace_write.writable_roots')) {
      rootsStart = i;
      topLevelKey = !section;
      let buf = val;
      let j = i;
      while (buf.includes('[') && !buf.includes(']') && j + 1 < lines.length) {
        j++;
        buf += '\n' + stripTomlComment(lines[j]).trim();
      }
      rootsEnd = j;
      break;
    }
  }

  let updatedText;
  if (rootsStart >= 0) {
    const replacementLine = `${topLevelKey ? 'sandbox_workspace_write.writable_roots' : 'writable_roots'} = ${arrayLiteral}`;
    const rebuilt = [...lines.slice(0, rootsStart), replacementLine, ...lines.slice(rootsEnd + 1)];
    updatedText = rebuilt.join('\n');
    if (!updatedText.endsWith('\n')) updatedText += '\n';
  } else if (sectionLine >= 0) {
    const rebuilt = [...lines.slice(0, sectionLine + 1), `writable_roots = ${arrayLiteral}`, ...lines.slice(sectionLine + 1)];
    updatedText = rebuilt.join('\n');
    if (!updatedText.endsWith('\n')) updatedText += '\n';
  } else {
    const prefix = original ? (original.endsWith('\n') ? original + '\n' : original + '\n\n') : '';
    updatedText = `${prefix}[sandbox_workspace_write]\nwritable_roots = ${arrayLiteral}\n`;
  }

  const tmp = `${info.configPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, updatedText, { flag: 'wx', mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, info.configPath);
  } finally {
    try {
      unlinkSync(tmp);
    } catch {}
  }

  return { ok: true, changed: true, missingHost: false, ...inspectCodexSandboxConfig(roomHome, env) };
}
