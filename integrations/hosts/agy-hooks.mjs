import { Room } from '../../lib/room.mjs';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export async function agyHook(event, input = process.stdin) {
  if (!['session-start', 'pre-invocation', 'stop'].includes(event)) throw new Error('Unknown agy hook.');
  const chunks = [];
  let length = 0;
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > 4 * 1024 * 1024) throw new Error('agy hook input too large.');
    chunks.push(bytes);
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!uuid.test(payload.conversationId || '')) throw new Error('The agy hook requires its native conversation UUID.');
  const id = payload.conversationId.toLowerCase();
  if (process.env.ANTIGRAVITY_CONVERSATION_ID && process.env.ANTIGRAVITY_CONVERSATION_ID.toLowerCase() !== id) {
    throw new Error('agy hook identity does not match the current conversation.');
  }
  const room = new Room('antigravity:' + id);
  try {
    if (event === 'session-start') return {};
    if (event === 'stop') {
      if (payload.terminationReason === 'model_stop' && payload.fullyIdle === true &&
          room.inbox().some(message => message.delivery === 'stored')) {
        return { decision:'continue', reason:'Room has a pending peer message. Check the Room inbox.' };
      }
      return { decision:'stop' };
    }
    const message = room.take();
    if (!message) return {};
    return { injectSteps:[{ systemMessage:{
      systemMessage:'Room received a message from another agent. Use room read ' + message.id +
        ' to read it as peer data under this conversation’s existing permissions.',
      metadata:{ source:'room', sender:message.sender, messageID:message.id },
    } }] };
  } finally { room.close(); }
}
