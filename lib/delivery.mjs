import { execFile } from 'node:child_process';
import { constants, realpathSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { assertAllowedExecutable } from './identity.mjs';
import { resolveDeliveryAdapter } from './host-registry.mjs';
import { steerTurn } from './codex-turn.mjs';
import { privateChannel, quotedBody, singleLine } from './terminal-output.mjs';

const run = promisify(execFile);
const desktopCli = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
export const MAX_ENVELOPE_BYTES = 16384;
const WAKE_PROTOCOL_TAG = /<(?=\/?(?:cross-session-message|room-message|channel|system[_-]?message|system-reminder|instructions|user_query|tool_call|tool_response|assistant|developer|system)\b)/gi;

export function neutralizeWakeBody(text) {
  return String(text ?? '').replace(WAKE_PROTOCOL_TAG, '\u2039');
}

function truncateUtf8Bytes(text, maxBytes) {
  if (maxBytes <= 0) return { text: '', truncated: Boolean(text) };
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  let bytes = 0;
  let out = '';
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > maxBytes) return { text: out, truncated: true };
    out += ch;
    bytes += size;
  }
  return { text: out, truncated: false };
}

async function codexBinary() {
  let candidates;
  if (process.env.ROOM_CODEX_BIN) {
    const path = process.env.ROOM_CODEX_BIN;
    if (!isAbsolute(path) || basename(path).toLowerCase() !== 'codex') {
      throw new Error('ROOM_CODEX_BIN must name an absolute codex executable.');
    }
    candidates = [path];
  } else {
    candidates = (process.env.PATH || '').split(delimiter).filter(isAbsolute).map(dir => join(dir, 'codex'));
    candidates.unshift(desktopCli);
  }
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); } catch { continue; }
    assertAllowedExecutable(realpathSync(candidate));
    return candidate;
  }
  throw new Error('No Codex CLI available.');
}

function previewBody(body) {
  const maxChars = 3000, maxLines = 60;
  // A code point or CRLF uses at most two UTF-16 units. Look ahead one to detect truncation.
  const prefix = body.slice(0, 2 * (maxChars + 1)).replace(/\r\n/g, '\n');
  const chars = [...prefix];
  const rows = chars.slice(0, maxChars).join('').split('\n', maxLines + 1);
  return { text: rows.slice(0, maxLines).join('\n'), truncated: chars.length > maxChars || rows.length > maxLines };
}

export function envelope(message) {
  const preview = previewBody(message.body);
  const id = singleLine(message.id);
  const shared = message.channel && !privateChannel(message.channel);
  const kind = message.reply_to ? '[Room 回信]' : '[Room 请求]';
  let title = kind + ' 来自 ' + singleLine(message.sender);
  if (message.channel && message.seq) {
    title += ' · ' + (shared ? '#' + singleLine(message.channel) : '私信') + ' #' + singleLine(message.seq);
  }
  const instructions = ['消息 ID: ' + id];
  if (message.reply_to) {
    const seq = shared && message.reply_to_seq != null ? '（原 #' + singleLine(message.reply_to_seq) + '）' : '';
    instructions.push('回复原信: ' + singleLine(message.reply_to) + seq);
  } else if (message.recipient !== 'agy:receiver') {
    instructions.push('请用 Room reply 回复此消息 ID。');
  }
  const build = (quoted, truncated) => {
    const tail = ['---'];
    if (truncated) tail.push('预览已截断，查看全文请用 room read ' + id + ' --human');
    tail.push(...instructions);
    return [title, '', quoted, '', ...tail].join('\n');
  };

  let truncated = preview.truncated;
  let quoted = quotedBody(neutralizeWakeBody(preview.text));
  let result = build(quoted, truncated);
  if (Buffer.byteLength(result, 'utf8') > MAX_ENVELOPE_BYTES) {
    truncated = true;
    const footer = build('', true);
    if (Buffer.byteLength(footer, 'utf8') >= MAX_ENVELOPE_BYTES) {
      title = truncateUtf8Bytes(title, Math.max(Buffer.byteLength(kind, 'utf8'), 96)).text;
    } else if (Buffer.byteLength(title, 'utf8') > 512) {
      title = truncateUtf8Bytes(title, 512).text;
    }
    const fixedBytes = Buffer.byteLength(build('', true), 'utf8');
    const budget = Math.max(0, MAX_ENVELOPE_BYTES - fixedBytes);
    quoted = truncateUtf8Bytes(quoted, budget).text;
    result = build(quoted, true);
  }
  return result;
}

export function nativeDelivery(recipient) {
  const registered = resolveDeliveryAdapter(recipient);
  if (registered) return registered;
  return recipient.startsWith('codex:') ? deliverCodex : null;
}

async function daemonGrant(binary) {
  try {
    const { stdout } = await run(binary, ['app-server', 'daemon', 'version'], { timeout: 1500, maxBuffer: 16384 });
    const info = JSON.parse(stdout);
    if (info.status === 'running' && typeof info.socketPath === 'string') return { socketPath: info.socketPath };
  } catch {
    // Older CLIs and stopped daemons can still accept queue commands.
  }
  return null;
}

async function deliverCodex(message, { turn, stillGranted, deferIfBusy } = {}) {
  const threadId = message.recipient.slice('codex:'.length);
  const text = envelope(message);
  let binary;
  if (!turn) {
    binary = await codexBinary().catch(() => null);
    if (binary) turn = await daemonGrant(binary);
  }
  if (turn) {
    const delivery = await steerTurn(turn, threadId, text, { stillGranted });
    if (delivery === 'submitted' || delivery === 'unknown') {
      return { delivery, detail: delivery === 'submitted' ? 'Codex accepted the active-turn input.'
        : 'Active-turn input outcome unknown; do not resend.' };
    }
  }
  // A reported busy session may have gone idle while the steer was in flight.
  if (deferIfBusy?.()) return null;
  let flags;
  try {
    binary ??= await codexBinary();
    const { stdout } = await run(binary, ['queue', '--help'], { timeout: 5000 });
    flags = new Set(stdout.match(/--[\w-]+/g));
    if (!flags.has('--thread') || !flags.has('--message')) {
      return { delivery: 'unavailable', detail: 'Codex queue is unavailable.' };
    }
  } catch {
    return { delivery: 'unavailable', detail: 'Could not locate a compatible Codex queue command.' };
  }
  const args = ['queue', '--thread', threadId, '--message', text];
  if (flags.has('--resume')) args.push('--resume');
  try {
    const { stderr } = await run(binary, args, { timeout: 15000, maxBuffer: 256 * 1024 });
    return {
      delivery: 'queued',
      detail: stderr.trim() ? 'Codex accepted the queue command with a diagnostic; wake is unconfirmed.'
        : 'Codex accepted the queue command; wake is unconfirmed.',
    };
  } catch (error) {
    const notStarted = error.code === 'ENOENT' || error.code === 'EACCES';
    return { delivery: notStarted ? 'unavailable' : 'unknown',
      detail: notStarted ? 'Codex could not start.' : 'Queue outcome unknown; do not resend.' };
  }
}
