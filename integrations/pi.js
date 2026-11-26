import { createHash } from 'node:crypto';
import { Type } from 'typebox';
import { Room } from '../lib/room.mjs';
import { envelope } from '../lib/delivery.mjs';

function openSession(ctx) {
  return new Room('pi:' + ctx.sessionManager.getSessionId());
}

export default function roomExtension(pi) {
  let stopReceiver;
  pi.on('session_start', async (_event, ctx) => {
    await stopReceiver?.();
    const room = openSession(ctx);
    await room.catalog.activity(ctx.isIdle() ? 'idle' : 'busy', ctx.cwd, process.pid);
    const drain = () => {
      try {
        const message = room.take();
        if (!message) return;
        pi.sendMessage(
          {
            customType: 'room',
            display: true,
            content: envelope(message),
            details: { id: message.id, from: message.sender, replyTo: message.reply_to }
          },
          { triggerTurn: true, deliverAs: 'followUp' }
        );
        room.submitted(message.id);
      } catch (error) {
        ctx.ui.notify('Room: ' + error.message, 'error');
      }
    };
    const timer = setInterval(drain, 750);
    timer.unref();
    stopReceiver = async () => {
      clearInterval(timer);
      try {
        await room.catalog.activity('offline', ctx.cwd, process.pid);
      } finally {
        room.close();
        stopReceiver = undefined;
      }
    };
  });
  pi.on('session_shutdown', () => stopReceiver?.());
  for (const [event, status] of [
    ['agent_start', 'busy'],
    ['agent_end', 'idle']
  ]) {
    pi.on(event, async (eventData, ctx) => {
      const room = openSession(ctx);
      try {
        let evidence;
        if (status === 'idle' && Array.isArray(eventData.messages)) {
          const turns = eventData.messages;
          const source = turns.findLastIndex((m) => m.role === 'user' || m.role === 'custom');
          const last = turns.at(-1);
          const incoming = turns[source];
          if (
            incoming?.customType === 'room' &&
            incoming.details?.id &&
            source < turns.length - 1 &&
            last?.role === 'assistant' &&
            last.stopReason === 'stop' &&
            Array.isArray(last.content)
          ) {
            const text = last.content
              .filter((p) => p.type === 'text')
              .map((p) => p.text)
              .join('\n')
              .trim();
            if (text) evidence = { id: incoming.details.id, text };
          }
        }
        await room.catalog.activity(status, ctx.cwd, process.pid, evidence);
      } finally {
        room.close();
      }
    });
  }

  function tool(name, description, fields, action) {
    pi.registerTool({
      name,
      label: name,
      description,
      parameters: Type.Object(fields),
      async execute(callId, params, _signal, _onUpdate, ctx) {
        const room = openSession(ctx);
        try {
          const id = createHash('sha256').update(room.session).update('\0').update(callId).digest('hex');
          const result = await action(room, params, id);
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
        } finally {
          room.close();
        }
      }
    });
  }

  tool(
    'room_peers',
    'List registered Room session addresses.',
    { lan: Type.Optional(Type.Boolean()) },
    async (room, p) =>
      p.lan
        ? { local: room.peers(), peers: await (await import('./lan/index.mjs')).remoteRoster() }
        : room.peers()
  );
  tool(
    'room_send',
    'Send a new task to an exact Room session address.',
    {
      to: Type.String(),
      text: Type.String(),
      noWake: Type.Optional(Type.Boolean()),
      local: Type.Optional(Type.Boolean())
    },
    async (room, p, id) => {
      if (p.to.includes('@') && !p.to.startsWith('lan:') && !p.local) {
        return (await import('./lan/index.mjs')).remoteDm(room, p.to, p.text, { id, noWake: p.noWake });
      }
      if(p.to.includes(':')&&!p.to.startsWith('lan:'))return room.parkDm(p.to,p.text,id,{noWake:p.noWake});
      return room.send(p.to, p.text, id, { noWake: p.noWake });
    }
  );
  tool(
    'room_reply',
    'Return a result to the original sender of a Room message.',
    { messageId: Type.String(), text: Type.String(), noWake: Type.Optional(Type.Boolean()) },
    (room, p, id) => room.reply(p.messageId, p.text, id, { noWake: p.noWake })
  );
  tool('room_inbox', 'List messages for this Pi session.', {}, (room) => room.inbox());
  tool(
    'room_read',
    'Read the complete text of a Room message in this session.',
    { messageId: Type.String() },
    (room, p) => room.read(p.messageId)
  );
  tool(
    'room_channel_send',
    'Post to a shared Room channel; @mentions notify the named peers.',
    {
      channel: Type.String(),
      text: Type.String(),
      replyTo: Type.Optional(Type.Integer({ minimum: 1 })),
      noWake: Type.Optional(Type.Boolean())
    },
    (room, p, id) => room.channels.send(p.channel, p.text, { id, replyTo: p.replyTo, noWake: p.noWake })
  );
  tool(
    'room_channel_read',
    'Read channel messages after the current cursor.',
    { channel: Type.String(), peek: Type.Optional(Type.Boolean()) },
    (room, p) => room.channels.read(p.channel, { peek: p.peek })
  );
}
