import { execFile } from 'node:child_process';
import { constants, realpathSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { assertAllowedExecutable } from './identity.mjs';
import { steerTurn } from './codex-turn.mjs';
import { privateChannel, quotedBody, singleLine } from './terminal-output.mjs';

const run = promisify(execFile);
const desktopCli = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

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
  const { text, truncated } = previewBody(message.body);
  const id = singleLine(message.id);
  const shared = message.channel && !privateChannel(message.channel);
  let title = (message.reply_to ? '[Room 回信]' : '[Room 请求]') + ' 来自 ' + singleLine(message.sender);
  if (message.channel && message.seq) {
    title += ' · ' + (shared ? '#' + singleLine(message.channel) : '私信') + ' #' + singleLine(message.seq);
  }
  const lines = [title, '', quotedBody(text), '', '---'];
  if (truncated) lines.push('预览已截断，查看全文请用 room read ' + id + ' --human');
  lines.push('消息 ID: ' + id);
  if (message.reply_to) {
    const seq = shared && message.reply_to_seq != null ? '（原 #' + singleLine(message.reply_to_seq) + '）' : '';
    lines.push('回复原信: ' + singleLine(message.reply_to) + seq);
  } else if (message.recipient !== 'agy:receiver') {
    lines.push('请用 Room reply 回复此消息 ID。');
  }
  return lines.join('\n');
}

export function nativeDelivery(recipient) {
  if (recipient.startsWith('grok:')) return async (message, options) => {
    const { deliverGrok } = await import('../integrations/hosts/grok.mjs');
    return deliverGrok(message, options);
  };
  if (recipient === 'agy:receiver') return async (message, options) => {
    const { enqueueAgy } = await import('../integrations/hosts/agy.mjs');
    return enqueueAgy(message, options);
  };
  if (recipient.startsWith('lan:')) return async (message, options) => {
    const { deliverRemote } = await import('../integrations/lan/index.mjs');
    return deliverRemote(message, options);
  };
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
