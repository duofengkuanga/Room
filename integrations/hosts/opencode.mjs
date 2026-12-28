import { AsyncLocalStorage } from 'node:async_hooks';
import { Room } from '../../lib/room.mjs';
import { envelope } from '../../lib/delivery.mjs';
import { assertAllowedRuntime } from '../../lib/identity.mjs';

const valid = id => typeof id === 'string' && /^ses_[A-Za-z0-9]{1,51}$/.test(id);

export default {
  id: 'room',
  async setup(ctx) {
    assertAllowedRuntime();
    const scope = new AsyncLocalStorage();
    const sessions = new Map();
    const hooks = [];
    const events = new AbortController();
    let stopped = false;

    function forget(id) {
      const session = sessions.get(id);
      if (!session) return;
      sessions.delete(id);
      try {
        session.room?.catalog.receiverDisconnected();
      } finally {
        if (!session.busy) session.room?.close();
      }
    }
    async function observe(id) {
      if (stopped || !valid(id)) return;
      let session = sessions.get(id);
      if (!session) {
        session = { room:null, busy:false, ready:null };
        sessions.set(id,session);
        session.ready = (async () => {
          try {
            const info = await ctx.session.get({ sessionID:id });
            if (sessions.get(id) !== session || stopped) return;
            if (!info || info.time?.archived) { forget(id); return; }
            session.room = new Room('opencode:' + id);
            session.room.catalog.receiverConnected(info.directory);
          } catch (error) {
            if (sessions.get(id) === session) forget(id);
            throw error;
          }
        })();
      }
      await session.ready;
    }
    async function drain(id, session) {
      if (!session.room || session.busy) return;
      session.busy = true;
      try {
        if (!session.room.hasPending()) return;
        const info = await ctx.session.get({ sessionID:id });
        if (stopped || sessions.get(id)!==session) return;
        if (!info || info.time?.archived) { forget(id); return; }
        const message = session.room.take();
        if (!message) return;
        const admission = await ctx.session.prompt({ sessionID:id, text:envelope(message), delivery:'queue',
          metadata:{ source:'room', messageID:message.id } });
        if (admission?.sessionID===id && admission.delivery==='queue') session.room.submitted(message.id, 'queued');
      } catch (error) {
        console.error('Room OpenCode queue:',error.message);
      } finally {
        session.busy = false;
        if (sessions.get(id)!==session) session.room.close();
      }
    }
    const timer = setInterval(() => {
      for (const [id,session] of sessions) void drain(id,session);
    },350);
    timer.unref();
    async function stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      events.abort();
      for (const id of [...sessions.keys()]) {
        try { forget(id); } catch {}
      }
      await Promise.allSettled(hooks.map(hook=>hook.dispose()));
    }
    try {
      hooks.push(await ctx.command.transform(editor => {
        editor.add({
          name: 'room',
          description: '查看 Room 会话，或请当前 agent 处理协作任务',
          async execute({ sessionID, prompt, delivery }) {
            const skills = prompt.skills ?? [];
            await ctx.session.prompt({
              ...prompt,
              sessionID,
              text: (prompt?.text ?? '').trim() ? prompt.text : '显示我的 Room 会话地址和已登记的同行。',
              skills: skills.some(skill => skill.id === 'room') ? skills : [...skills, { id: 'room' }],
              delivery,
            });
          },
        });
      }));
      hooks.push(await ctx.session.hook('prompt', event=>observe(event.sessionID)));
      hooks.push(await ctx.session.hook('context', event=>observe(event.sessionID)));
      hooks.push(await ctx.tool.transform(editor => {
        for (const tool of editor.list()) {
          const execute = tool.execute;
          editor.update(tool.id, draft => {
            draft.execute = async (input, context) => {
              await observe(context.sessionID);
              return scope.run(context.sessionID, () => execute(input, context));
            };
          });
        }
      }));
      hooks.push(await ctx.shell.hook('create.before', event => {
        const id = scope.getStore();
        if (!stopped && sessions.get(id)?.room) event.env.ROOM_SESSION = 'opencode:' + id;
      }));
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types:['session.deleted','session.archived','session.moved'], signal:events.signal,
          })) {
            const sid = event?.data?.sessionID;
            if (sid) {
              try { forget(sid); } catch (error) { console.error('Room OpenCode forget:', error.message); }
            }
          }
        } catch (error) {
          if (!stopped) console.error('Room OpenCode host events:',error.message);
        } finally { await stop(); }
      })();
      return stop;
    } catch (error) { await stop(); throw error; }
  },
};
