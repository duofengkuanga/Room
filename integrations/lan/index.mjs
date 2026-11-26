import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { basename, isAbsolute } from 'node:path';
import { Room } from '../../lib/room.mjs';
import { assertAllowedHost, assertAllowedRuntime } from '../../lib/identity.mjs';
import { cmdLan, lanWhoJson } from './lan-cli.mjs';
import { connectPeer, remoteWho } from './lan-client.mjs';
import { findPeer, loadOrCreateIdentity, peerActive } from './lan-store.mjs';
import { localEndpoint } from './bridge.mjs';
import { lanMessages } from './i18n-lan.mjs';
import { LAN_DAEMON_COMMAND, runLanDaemon } from './lan-daemon.mjs';

const runner = fileURLToPath(new URL('./runner.mjs', import.meta.url));
export { lanWhoJson, lanWhoJson as remoteRoster };

export async function lanCommand(argv) {
  assertAllowedRuntime();
  if (argv[0] === '--room-home') {
    if (!argv[1] || !isAbsolute(argv[1])) throw new Error('Absolute Room home path required.');
    process.env.ROOM_HOME = argv[1];
    argv = argv.slice(2);
  }
  if (argv.length === 1 && argv[0] === LAN_DAEMON_COMMAND) return runLanDaemon('1', 'en');
  const options = Object.fromEntries(['port', 'bind', 'name', 'label', 'addr', 'for'].map(k => [k, {type: 'string'}]));
  for (const k of ['no-discover', 'discover', 'code', 'forever', 'once', 'json', 'help']) options[k] = {type: 'boolean'};
  const {values, positionals} = parseArgs({ args: argv, options, allowPositionals: true });
  const lang = (process.env.ROOM_LANG || process.env.LANG || '').startsWith('zh') ? 'zh' : 'en';
  if (values.help) { console.log(lanMessages(lang).help); return; }
  const standalone = Boolean(process.versions.bun && process.env.ROOM_STANDALONE === '1' &&
    !/^bun(?:\.exe)?$/i.test(basename(process.execPath)));
  await cmdLan({ lang, version: '1', positional: positionals, flags: new Map(Object.entries(values)), standalone,
    selfCommand: standalone ? [process.execPath, 'lan'] : [process.execPath, runner],
    fail(message) { throw new Error(message); } });
}

function split(target) {
  const at = target.lastIndexOf('@');
  if (at < 1 || at === target.length - 1) throw new Error('Expected host:session@paired-peer.');
  return { to: target.slice(0, at), peer: target.slice(at + 1).toLowerCase() };
}

const receiptPrefix = 'Remote commit confirmed: ';

function remoteResult(result) {
  let receipt = null;
  if (result.detail?.startsWith(receiptPrefix)) {
    try {
      const saved = JSON.parse(result.detail.slice(receiptPrefix.length));
      if (typeof saved.channel === 'string' && /^dm-[\da-f]{40}$/.test(saved.channel) &&
          Number.isSafeInteger(saved.seq) && saved.seq >= 1 && typeof saved.delivery === 'string') receipt = saved;
    } catch { /* An incomplete local receipt cannot establish a remote commit. */ }
  }
  const stored = receipt ? true : result.delivery === 'unavailable' && !result.detail?.startsWith(receiptPrefix) ? false : null;
  const delivery = receipt?.delivery ?? result.delivery;
  const wake = stored === null ? 'unknown' : ({stored: 'parked', queued: 'accepted', submitted: 'accepted', unavailable: 'failed',
    skipped: 'skipped', deferred: 'deferred', parked: 'parked', unknown: 'unknown'}[delivery] ?? 'unknown');
  return { ...result, local_channel:result.channel, local_seq:result.seq, channel:receipt?.channel ?? null,
    seq:receipt?.seq ?? null, remote: true, remote_stored: stored, stored, wake };
}

function conflict(prior) {
  const existing = prior.recipient.startsWith('lan:') ? remoteResult(prior) : { ...prior, stored:true };
  return { id:prior.id, remote:true, code:409, conflict:true, stored:null, remote_stored:null, wake:'unknown',
    detail:'The message ID belongs to an existing send; its requested content or canonical route could not be matched.',
    existing:{ id:prior.id, recipient:prior.recipient, stored:existing.stored,
      channel:existing.channel, seq:existing.seq, wake:existing.wake ?? existing.delivery } };
}

function matches(prior, body, noWake, batchItems) {
  return prior.recipient.startsWith('lan:') && prior.body === body && Boolean(prior.quiet) === noWake &&
    prior.batch_items === (batchItems ?? 1) && prior.reply_to === null;
}

export async function remoteDm(room, target, body, { id, noWake = false, batchItems } = {}, lookupRoster = remoteWho) {
  const { to: requested, peer: query } = split(target);
  const env = { ...process.env, ROOM_HOME: room.home };
  const prior = id ? room.sentMessage(id) : null;
  const peer = findPeer(query, env);
  localEndpoint(room.session);
  if (prior && !matches(prior, body, noWake, batchItems)) return conflict(prior);
  const fingerprint = peer?.fingerprint ?? (/^[a-z2-7]{52}$/.test(query) ? query : null);
  if (prior && split(prior.recipient.slice(4)).peer !== fingerprint) return conflict(prior);
  if (!prior && (!peer || !peerActive(peer))) throw new Error('An active paired peer is required.');
  if (typeof body !== 'string' || !body.trim() || Buffer.byteLength(body) > 100000) throw new Error('Invalid LAN message text.');
  let to;
  if (requested.includes(':')) to = localEndpoint(requested);
  else {
    assertAllowedHost(requested);
    if (prior && (!peer || !peerActive(peer))) return conflict(prior);
    let entries;
    try { ({ entries } = await lookupRoster(peer,loadOrCreateIdentity(env),env)); }
    catch (error) { if (prior) return conflict(prior); throw error; }
    const key = requested.toLowerCase();
    const hits = entries.filter(entry => [entry.label,entry.short].some(alias => alias?.toLowerCase() === key));
    if (hits.length !== 1) {
      if (prior) return conflict(prior);
      throw new Error('No unique remote alias. Use a complete host:session address.');
    }
    to = localEndpoint(hits[0].address);
  }
  const remote = 'lan:' + to + '@' + fingerprint;
  if (prior) {
    if (prior.recipient !== remote) return conflict(prior);
    if (prior.delivery !== 'stored' || !peer || !peerActive(peer)) return remoteResult(prior);
  }
  new Room(remote, room.home).close();
  try {
    return remoteResult(await room.send(remote, body, id, { noWake, batchItems }));
  } catch (error) {
    // A concurrent caller can commit after our initial lookup, or native dispatch can fail after commit.
    const committedId = id || (error.stored === true && error.id);
    const committed = committedId && room.sentMessage(committedId);
    if (!committed) throw error;
    return committed.recipient === remote && matches(committed, body, noWake, batchItems)
      ? remoteResult(committed) : conflict(committed);
  }
}

export async function deliverRemote(message, { noWake = false, home } = {}) {
  const env = { ...process.env, ...(home ? { ROOM_HOME: home } : {}) };
  const { to: requested, peer: fingerprint } = split(message.recipient.slice(4));
  const to = localEndpoint(requested);
  const peer = findPeer(fingerprint, env);
  if (!peer || peer.fingerprint !== fingerprint || !peerActive(peer)) {
    return { delivery: 'unavailable', detail: 'Peer trust is inactive.' };
  }
  let conn;
  try {
    localEndpoint(message.sender);
    conn = await connectPeer(peer, loadOrCreateIdentity(env), env);
  } catch { return { delivery: 'unavailable', detail: 'Paired peer unavailable.' }; }
  if (!conn.paired) {
    conn.channel.destroy();
    return { delivery: 'unavailable', detail: 'Peer refused this machine.' };
  }
  try {
    conn.channel.send({ op: noWake ? 'dm-quiet' : 'dm', id: message.id, from: message.sender,
      to, body: message.body, reply_to: message.reply_to });
    const result = await conn.channel.receive(45000);
    if (result?.ok === false) return { delivery: 'unavailable', detail: 'Remote request refused.' };
    if (result?.ok !== true || result.id !== message.id || result.stored === null ||
        !['stored','submitted','queued','skipped','deferred','parked','unavailable','unknown'].includes(result.delivery) ||
        typeof result.channel !== 'string' || !/^dm-[\da-f]{40}$/.test(result.channel) ||
        !Number.isSafeInteger(result.seq) || result.seq < 1 ||
        (noWake && result.delivery !== 'skipped')) {
      return { delivery: 'unknown', detail: 'Remote commit unknown; do not resend.' };
    }
    return { delivery: result.delivery === 'stored' ? 'submitted' : result.delivery,
      detail: receiptPrefix + JSON.stringify({delivery:result.delivery, channel:result.channel, seq:result.seq}) };
  } catch { return { delivery: 'unknown', detail: 'Remote commit unknown; do not resend.' }; }
  finally { conn.channel.destroy(); }
}
