import { createHash } from 'node:crypto';
import { Type } from 'typebox';
import { Room } from '../lib/room.mjs';
import { envelope } from '../lib/delivery.mjs';

function openSession(ctx) {
  return new Room('pi:' + ctx.sessionManager.getSessionId());
}

export default function roomExtension(pi) {
  let stopReceiver;
  pi.on('session_start', (_event, ctx) => {
    stopReceiver?.();
    const room = openSession(ctx);
    const drain = () => {
      try {
        const message = room.take();
        if (!message) return;
        pi.sendMessage({
          customType: 'room',
          display: true,
          content: envelope(message),
          details: { id: message.id, from: message.sender, replyTo: message.reply_to },
        }, { triggerTurn: true, deliverAs: 'followUp' });
        room.submitted(message.id);
      } catch (error) {
        ctx.ui.notify('Room: ' + error.message, 'error');
      }
    };
    const timer = setInterval(drain, 750);
    timer.unref();
    stopReceiver = () => {
      clearInterval(timer);
      room.close();
      stopReceiver = undefined;
    };
  });
  pi.on('session_shutdown', () => stopReceiver?.());

  function tool(name, description, fields, action) {
    pi.registerTool({
      name, label: name, description, parameters: Type.Object(fields),
      async execute(callId, params, _signal, _onUpdate, ctx) {
        const room = openSession(ctx);
        try {
          const id = createHash('sha256').update(room.session).update('\0').update(callId).digest('hex');
          const result = await action(room, params, id);
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
        } finally {
          room.close();
        }
      },
    });
  }

  tool('room_peers', 'List registered Room session addresses.', {}, room => room.peers());
  tool('room_send', 'Send a new task to an exact Room session address.',
    { to: Type.String(), text: Type.String() }, (room, p, id) => room.send(p.to, p.text, id));
  tool('room_reply', 'Return a result to the original sender of a Room message.',
    { messageId: Type.String(), text: Type.String() }, (room, p, id) => room.reply(p.messageId, p.text, id));
  tool('room_inbox', 'List messages for this Pi session.', {}, room => room.inbox());
  tool('room_read', 'Read the complete text of a Room message in this session.',
    { messageId: Type.String() }, (room, p) => room.read(p.messageId));
}
