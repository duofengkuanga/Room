import { Room } from '../../lib/room.mjs';
import { address } from '../../lib/identity.mjs';
import { roomHome } from '../../lib/fs-store.mjs';

export function localEndpoint(value) {
  const canonical = address(value);
  if (canonical.startsWith('lan:')) throw new Error('A paired machine cannot relay to another machine.');
  return canonical;
}

export function lanWhoEntries(env) {
  const room = new Room(null, roomHome(env));
  try {
    const enrolled = new Set(room.enrolledSessions());
    return room.catalog.list().filter(row => enrolled.has(row.address)).flatMap(row => {
      try {
        const canonical = localEndpoint(row.address);
        return [{ address: canonical, kind: row.host, short: row.id, status: row.status,
          ...(row.name ? {label:row.name} : {}) }];
      } catch { return []; }
    });
  } finally { room.close(); }
}

// The authenticated fingerprint comes from the handshake. The sender cannot choose its local namespace.
export async function handleLanDm(req, peer, env, admit) {
  let to, from;
  try {
    to = localEndpoint(req.to);
    from = localEndpoint(req.from);
  } catch { return { ok: false, error: 'bad-address' }; }
  const validId = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id);
  if (!validId(req.id) || (req.reply_to != null && !validId(req.reply_to)) ||
      typeof req.body !== 'string' || !req.body.trim() || Buffer.byteLength(req.body) > 100000) {
    return { ok: false, error: 'bad-request' };
  }
  const origin = 'lan:' + from + '@' + peer.fingerprint;
  let registry;
  try {
    registry = new Room(null, roomHome(env));
    if (!registry.enrolledSessions().includes(to)) return { ok: false, error: 'not-found' };
    if (req.reply_to != null && !registry.hasMessageRoute(req.reply_to, to, origin)) {
      return { ok: false, error: 'bad-reply-route' };
    }
  } catch {
    return { ok: false, error: 'not-stored' };
  } finally { registry?.close(); }
  let sender;
  try {
    sender = new Room(origin, roomHome(env));
  } catch {
    return { ok: false, error: 'not-stored' };
  }
  let denial;
  let reachedCommit = false;
  function authorizeStore(replay) {
    reachedCommit = true;
    const grant = admit(replay);
    if (grant !== true && typeof grant !== 'function') {
      denial = grant === 'quota-exceeded' ? grant : 'unpaired';
      throw new Error(denial);
    }
    return rolledBack => {
      if (typeof grant === 'function') grant(rolledBack);
      if (rolledBack && !replay) denial = 'not-stored';
    };
  }
  const options = { noWake: req.op === 'dm-quiet', authorizeStore };
  try {
    let message;
    if (req.reply_to != null) {
      message = await sender.reply(req.reply_to, req.body, req.id, options);
    } else {
      message = await sender.send(to, req.body, req.id, options);
    }
    return { ok: true, id: message.id, delivery: message.delivery, channel: message.channel, seq: message.seq };
  } catch {
    if (denial) return { ok: false, error: denial };
    if (!reachedCommit) return { ok: false, error: 'not-stored' };
    // Admission and host delivery are separate. Report a matching durable commit even if the
    // dispatch failed before the normal receipt could be returned.
    try {
      const committed = sender.sentMessage(req.id);
      if (committed && committed.recipient === to && committed.body === req.body &&
          committed.reply_to === (req.reply_to ?? null) && Boolean(committed.quiet) === options.noWake) {
        return { ok:true, id:committed.id, delivery:committed.delivery === 'skipped' ? 'skipped' : 'unknown',
          channel:committed.channel, seq:committed.seq };
      }
    } catch { /* Without usable commit evidence, preserve uncertainty. */ }
    return { ok: true, id: req.id, delivery: 'unknown', stored: null };
  } finally { sender.close(); }
}
