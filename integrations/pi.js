import { createHash } from 'node:crypto';
import { Type } from 'typebox';
import { Room } from '../lib/room.mjs';
import { envelope } from '../lib/delivery.mjs';
import { runRoomSlash, sendDirect } from './slash.mjs';

function openSession(ctx) {
  return new Room('pi:' + ctx.sessionManager.getSessionId());
}

export default function roomExtension(pi) {
  pi.registerCommand('room', {
    description: '查看 Room 会话与收件箱，发任务或回信',
    async handler(args, ctx) {
      const room = openSession(ctx);
      try {
        const result = await runRoomSlash(room, args);
        if (result.prompt) pi.sendUserMessage(result.prompt, { deliverAs: 'followUp' });
        else ctx.ui.notify(result.text, result.level ?? 'info');
      } catch (error) {
        ctx.ui.notify(error.message, 'error');
      } finally {
        room.close();
      }
    }
  });

  let stopReceiver;
  pi.on('session_start', async (_event, ctx) => {
    await stopReceiver?.();
    const room = openSession(ctx);
    try {
      await room.catalog.activity(ctx.isIdle() ? 'idle' : 'busy', ctx.cwd, process.pid);
    } catch (error) {
      room.close();
      throw error;
    }
    const drain = () => {
      try {
        if (!room.hasPending()) return;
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
      stopReceiver = undefined;
      clearInterval(timer);
      try {
        await room.catalog.activity('offline', ctx.cwd, process.pid);
      } finally {
        room.close();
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
        if (status === 'idle' && Array.isArray(eventData?.messages)) {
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
    'List Room session addresses. Set verbose to discover peers with host, project, working directory, active and self.',
    { lan: Type.Optional(Type.Boolean()), verbose: Type.Optional(Type.Boolean()) },
    async (room, p) => {
      const local = p.verbose ? await room.catalog.discover() : room.peers();
      return p.lan ? { local, peers: await (await import('./lan/index.mjs')).remoteRoster() } : local;
    }
  );
  tool(
    'room_send',
    'Send one task to a Room address, name or host.project.',
    {
      to: Type.String(),
      text: Type.String(),
      noWake: Type.Optional(Type.Boolean()),
      local: Type.Optional(Type.Boolean())
    },
    (room, p, id) => sendDirect(room, p.to, p.text, id, p)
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
