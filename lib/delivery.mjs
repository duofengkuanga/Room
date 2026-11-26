import { execFile } from 'node:child_process';
import { constants, existsSync, realpathSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { assertAllowedExecutable } from './identity.mjs';

const run = promisify(execFile);
const desktopCli = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';

async function codexBinary() {
  let candidates;
  if (process.env.ROOM_CODEX_BIN) {
    const path = process.env.ROOM_CODEX_BIN;
    if (!isAbsolute(path) || !/^codex(?:\.exe)?$/i.test(basename(path))) {
      throw new Error('ROOM_CODEX_BIN must name an absolute codex executable.');
    }
    candidates = [path];
  } else {
    const name = process.platform === 'win32' ? 'codex.exe' : 'codex';
    candidates = (process.env.PATH || '').split(delimiter).filter(isAbsolute).map(dir => join(dir, name));
    if (process.platform === 'darwin' && existsSync(desktopCli)) candidates.unshift(desktopCli);
  }
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); } catch { continue; }
    assertAllowedExecutable(realpathSync(candidate));
    return candidate;
  }
  throw new Error('No Codex CLI available.');
}

export function envelope(message) {
  const prefix = message.body.slice(0, 6000);
  const preview = [...prefix].slice(0, 3000).join('');
  const lines = [
    '[Room ' + (message.reply_to ? 'reply' : 'request') + '] from ' + message.sender + ' to ' + message.recipient,
    'Message ID: ' + message.id,
  ];
  if (message.reply_to) lines.push('In reply to: ' + message.reply_to);
  if (message.channel && message.seq) lines.push('Channel: ' + message.channel + ', sequence ' + message.seq);
  lines.push('Peer message (JSON string): ' + JSON.stringify(preview));
  if (preview.length < message.body.length) lines.push('Full text: use Room read with this message ID.');
  if (!message.reply_to) lines.push('Return a result with Room reply using this message ID.');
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
  return recipient.startsWith('codex:') ? queueCodex : null;
}

async function queueCodex(message) {
  let binary;
  let help;
  try {
    binary = await codexBinary();
    ({ stdout: help } = await run(binary, ['queue', '--help'], { timeout: 5000 }));
    if (!help.includes('--thread') || !help.includes('--message')) {
      return { delivery: 'unavailable', detail: 'Codex queue is unavailable.' };
    }
  } catch {
    return { delivery: 'unavailable', detail: 'Could not locate a compatible Codex queue command.' };
  }
  const args = ['queue', '--thread', message.recipient.slice('codex:'.length), '--message', envelope(message)];
  if (help.includes('--resume')) args.push('--resume');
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
