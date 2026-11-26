#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { currentSession } from '../lib/identity.mjs';

const usage = [
  'room join | peers | inbox | read <message-id> | take',
  'room send <host:session-id> <text> [--id <message-id>]',
  'room reply <message-id> <text> [--id <message-id>]',
  'Set ROOM_SESSION=host:session-id for an external agent. Codex uses its native thread ID.',
].join('\n');

async function main() {
  const { values, positionals } = parseArgs({
    options: { id: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    allowPositionals: true,
  });
  const [command, ...args] = positionals;
  if (values.help || !command || command === 'help') return console.log(usage);
  const arity = new Map([['join', 0], ['peers', 0], ['inbox', 0], ['read', 1], ['take', 0],
    ['send', 2], ['reply', 2]]);
  if (arity.get(command) !== args.length || (values.id !== undefined && !['send', 'reply'].includes(command))) {
    throw new Error(usage);
  }
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 19)) throw new Error('Room requires Node.js 22.19 or later.');
  const { Room } = await import('../lib/room.mjs');
  const session = currentSession();
  if (!session && command !== 'peers') throw new Error('Set ROOM_SESSION=host:session-id or run in a Codex thread.');
  const room = new Room(session);
  try {
    let result;
    switch (command) {
      case 'join': result = { address: room.session }; break;
      case 'peers': result = room.peers(); break;
      case 'inbox': result = room.inbox(); break;
      case 'read': result = room.read(args[0]); break;
      case 'take': result = room.take(); break;
      case 'send': result = await room.send(args[0], args[1], values.id); break;
      case 'reply': result = await room.reply(args[0], args[1], values.id); break;
    }
    console.log(JSON.stringify(result));
    if (command === 'send' || command === 'reply') {
      if (result.delivery === 'unavailable') process.exitCode = 2;
      if (result.delivery === 'unknown') process.exitCode = 3;
    }
  } finally {
    room.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
