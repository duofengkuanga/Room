import { createInterface } from 'node:readline';
import { Room } from '../../lib/room.mjs';
import { envelope } from '../../lib/delivery.mjs';
import { assertAllowedRuntime } from '../../lib/identity.mjs';

assertAllowedRuntime();
const sessions = new Map();
const input = createInterface({ input: process.stdin });
const owner = Number(process.env.ROOM_HERMES_PARENT_PID || process.ppid);
let writable = true;
let failed = false;
const timer = setInterval(() => {
  if (owner > 1 && process.ppid !== owner) {
    process.stdin.destroy();
    input.close();
    return;
  }
  if (!writable) return;
  try {
    for (const [id, session] of sessions) {
      if (session.pending || !session.room.hasPending()) continue;
      const message = session.room.take();
      if (!message) continue;
      session.pending = message.id;
      writable = process.stdout.write(JSON.stringify({
        id, message: message.id, text: envelope(message),
      }) + '\n');
      if (!writable) break;
    }
  } catch (error) {
    fail(error);
  }
}, 350);

function fail(error) {
  if (failed) return;
  failed = true;
  process.stderr.write('Room mailbox: ' + error.message + '\n');
  process.exitCode = 1;
  clearInterval(timer);
  process.stdin.destroy();
  input.close();
}
function forget(id) {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  try {
    session.room.catalog.receiverDisconnected();
  } finally {
    session.room.close();
  }
}
process.stdout.on('drain', () => { writable = true; });
process.stdout.on('error', fail);
input.on('line', line => {
  if (failed) return;
  try {
    const { op, id, message, queued } = JSON.parse(line);
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:_-]{0,255}$/.test(id)) throw new Error('Invalid session ID.');
    const session = sessions.get(id);
    if (op === 'observe') {
      if (!session) {
        const room = new Room('hermes:' + id);
        sessions.set(id, { room, pending: null });
        room.catalog.receiverConnected(null);
      }
      process.stdout.write(JSON.stringify({ op:'observed', id }) + '\n');
    } else if (op === 'forget') {
      forget(id);
    } else if (op === 'result' && session && session.pending === message) {
      if (queued === true) session.room.submitted(message);
      session.pending = null;
    }
  } catch (error) {
    fail(error);
  }
});
input.on('close', () => {
  clearInterval(timer);
  for (const id of [...sessions.keys()]) {
    try { forget(id); } catch {}
  }
  process.stdin.destroy();
});
