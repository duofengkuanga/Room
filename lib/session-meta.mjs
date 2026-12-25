import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openReadOnlyDatabase } from './sqlite.mjs';
import { singleLine } from './terminal-output.mjs';

const MAX_TITLE_CHARS = 64;

function normalizeTitle(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = singleLine(raw).trim();
  if (!cleaned) return null;
  if (cleaned.length <= MAX_TITLE_CHARS) return cleaned;
  return cleaned.slice(0, MAX_TITLE_CHARS - 1).trimEnd() + '…';
}

function workspaceFromUris(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    for (const item of parsed) {
      if (typeof item !== 'string' || !item.trim()) continue;
      let path = item.trim();
      if (path.startsWith('file://')) {
        try {
          path = fileURLToPath(path);
        } catch {
          continue;
        }
      }
      if (isAbsolute(path) && !path.includes('\0')) return path;
    }
  } catch {}
  return null;
}

export function loadAntigravityMeta(ids, env = process.env) {
  const result = new Map();
  const wanted = [...new Set((ids || []).map((id) => String(id || '').trim().toLowerCase()).filter(Boolean))];
  if (!wanted.length) return result;
  const dbPath = join(env?.HOME || homedir(), '.gemini', 'antigravity-cli', 'conversation_summaries.db');
  if (!existsSync(dbPath)) return result;
  let db;
  try {
    db = openReadOnlyDatabase(dbPath);
    const placeholders = wanted.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT conversation_id, title, preview, workspace_uris
         FROM conversation_summaries
         WHERE lower(conversation_id) IN (${placeholders})`
      )
      .all(...wanted);
    for (const row of rows) {
      const id = String(row?.conversation_id || '').trim().toLowerCase();
      if (!id) continue;
      const title = normalizeTitle(row?.title) || normalizeTitle(row?.preview);
      const cwd = workspaceFromUris(row?.workspace_uris);
      if (title || cwd) result.set(id, { title, cwd });
    }
  } catch {
    return result;
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return result;
}

export function loadCodexMeta(ids, env = process.env) {
  const result = new Map();
  const wanted = new Set((ids || []).map((id) => String(id || '').trim().toLowerCase()).filter(Boolean));
  if (!wanted.size) return result;
  const codexHome = env?.CODEX_HOME || join(env?.HOME || homedir(), '.codex');
  const indexPath = join(codexHome, 'session_index.jsonl');
  if (!existsSync(indexPath)) return result;
  try {
    const text = readFileSync(indexPath, 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      const id = String(row?.id || '').trim().toLowerCase();
      if (!id || !wanted.has(id)) continue;
      const title = normalizeTitle(row?.thread_name);
      if (title) result.set(id, { title, cwd: null });
    }
  } catch {}
  return result;
}

export function loadSessionMetaMap(peers, env = process.env) {
  const agyIds = [];
  const codexIds = [];
  for (const peer of peers || []) {
    if (!peer || typeof peer.session !== 'string') continue;
    if (peer.host === 'antigravity') agyIds.push(peer.session);
    else if (peer.host === 'codex') codexIds.push(peer.session);
  }
  const agyMeta = loadAntigravityMeta(agyIds, env);
  const codexMeta = loadCodexMeta(codexIds, env);
  const out = new Map();
  for (const peer of peers || []) {
    if (!peer || typeof peer.address !== 'string') continue;
    const key = String(peer.session || '').trim().toLowerCase();
    const meta = peer.host === 'antigravity' ? agyMeta.get(key) : peer.host === 'codex' ? codexMeta.get(key) : null;
    if (meta) out.set(peer.address, meta);
  }
  return out;
}
