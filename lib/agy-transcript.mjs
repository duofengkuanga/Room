import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const UUID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export function agyCliHomeDir(env = process.env) {
  return env?.ANTIGRAVITY_CLI_HOME || join(env?.HOME || homedir(), '.gemini', 'antigravity-cli');
}

function readTailSafe(filePath, maxBytes) {
  let fd;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid() || st.size <= 0) return null;
    const readSize = Math.min(st.size, maxBytes);
    const start = st.size - readSize;
    const buf = Buffer.allocUnsafe(readSize);
    let offset = 0;
    while (offset < readSize) {
      const n = readSync(fd, buf, offset, readSize - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    const text = buf.toString('utf8', 0, offset);
    if (start > 0) {
      const nl = text.indexOf('\n');
      return nl >= 0 ? text.slice(nl + 1) : text;
    }
    return text;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function antigravityTranscriptPath(conversationId, env = process.env, preferFull = true) {
  const id = String(conversationId ?? '').trim().toLowerCase();
  if (!UUID_RE.test(id)) return null;
  const logsDir = join(agyCliHomeDir(env), 'brain', id, '.system_generated', 'logs');
  const candidates = preferFull
    ? [join(logsDir, 'transcript_full.jsonl'), join(logsDir, 'transcript.jsonl')]
    : [join(logsDir, 'transcript.jsonl'), join(logsDir, 'transcript_full.jsonl')];
  for (const path of candidates) {
    try {
      const st = lstatSync(path);
      if (!st.isSymbolicLink() && st.isFile() && st.uid === process.getuid()) return path;
    } catch {}
  }
  return null;
}

export function cleanAgyUserContent(raw) {
  const text = String(raw ?? '');
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(text);
  return (match ? match[1] : text).trim();
}

export function extractAntigravityTranscriptReply(conversationId, anchorNeedle = null, env = process.env) {
  const filePath = antigravityTranscriptPath(conversationId, env, true);
  if (!filePath) return null;
  const tail = readTailSafe(filePath, 2 * 1024 * 1024);
  if (!tail) return null;

  const steps = [];
  for (const line of tail.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      steps.push(JSON.parse(trimmed));
    } catch {}
  }
  if (!steps.length) return null;

  const needle = typeof anchorNeedle === 'string' && anchorNeedle.trim() ? anchorNeedle.trim() : null;
  let anchorIdx = -1;
  if (needle) {
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (s?.source !== 'MODEL' && typeof s?.content === 'string' && s.content.includes(needle)) {
        anchorIdx = i;
      }
    }
    if (anchorIdx < 0) return null;
  } else {
    for (let i = steps.length - 1; i >= 0; i--) {
      if (steps[i]?.source === 'USER_EXPLICIT' || steps[i]?.type === 'USER_INPUT') {
        anchorIdx = i;
        break;
      }
    }
  }

  let finalReply = null;
  let finalTs = null;
  let pendingTool = false;
  let modelActivity = false;
  for (let i = anchorIdx + 1; i < steps.length; i++) {
    const s = steps[i];
    if (!s || typeof s !== 'object') continue;
    if (s.source === 'USER_EXPLICIT' || s.type === 'USER_INPUT') {
      if (needle && typeof s.content === 'string' && s.content.includes(needle)) continue;
      if (finalReply) break;
      return null;
    }
    if (s.source === 'MODEL') {
      modelActivity = true;
      const hasTools = Array.isArray(s.tool_calls) && s.tool_calls.length > 0;
      const content = typeof s.content === 'string' ? s.content.trim() : '';
      const ts = typeof s.created_at === 'string' ? Date.parse(s.created_at) : null;
      if (s.type === 'PLANNER_RESPONSE') {
        if (hasTools) {
          pendingTool = true;
        } else if (content && s.status === 'DONE') {
          pendingTool = false;
          finalReply = content;
          finalTs = Number.isFinite(ts) ? ts : null;
        }
      }
    }
  }

  if (finalReply && !pendingTool) {
    return { text: finalReply, completedAt: finalTs, modelActivity };
  }
  return null;
}
