#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { currentSession, assertAllowedHost, assertAllowedRuntime } from '../lib/identity.mjs';

const usage = `room who [--json] [--lan] | whoami | rename <name> [--force] | rename --clear
room dm <peer> <text> | send <channel> <text> [--reply-to N] | reply <message-id> <text>
  [--as name] [--id id] [--no-wake] [--batch file] [--notify-when-idle] [--json]
room read <message-id|channel> [--since N] [--peek] | watch <channel> | inbox [--json]
room stats [channel] | activity idle|busy|offline | notify-when-idle <peer>
room peers | join | take | sessions | codex-sessions [--limit N]
room doctor [--fix] | skill install | upgrade [--check] | version
room lan <action> | agy <action> | cmux join|list|leave
room activity busy --endpoint <loopback-ws-url> --turn-id <native-turn>
Use --human for terminal output or --json for machine-readable receipts.`;
const stringFlags = [
  'id',
  'as',
  'batch',
  'reply-to',
  'since',
  'interval-ms',
  'limit',
  'codex',
  'codex-source',
  'endpoint',
  'turn-id'
];
const boolFlags = [
  'help',
  'json',
  'human',
  'verbose',
  'lan',
  'force',
  'clear',
  'peek',
  'include-self',
  'local',
  'no-wake',
  'notify-when-idle',
  'fix',
  'check',
  'channel'
];
const flags = Object.fromEntries([
  ...stringFlags.map((k) => [k, { type: 'string' }]),
  ...boolFlags.map((k) => [k, { type: 'boolean' }])
]);
flags.help.short = 'h';
const out = (value) => console.log(JSON.stringify(value));
function terminal(value) {
  return String(value ?? '').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
}
function showPost(row, includeSelf) {
  const body = row.self && !includeSelf ? '(own message)' : terminal(row.body);
  console.log('#' + terminal(row.channel) + ' ' + row.seq + ' ' + terminal(row.from) + ' ' + body);
}
let jsonOutput = false;
function exact(args, n) {
  if (args.length !== n) throw new Error(usage);
}
function number(value, min) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min) throw new Error('Invalid numeric option: ' + value);
  return n;
}
function wakeState(msg) {
  return (
    { stored: 'parked', queued: 'accepted', submitted: 'accepted', unavailable: 'failed' }[msg.delivery] ??
    msg.delivery
  );
}
function worst(states) {
  const order = ['unknown', 'failed', 'parked', 'deferred', 'accepted', 'skipped', 'none'];
  return order.find((s) => states.includes(s)) ?? 'none';
}
function source(override) {
  const native = currentSession();
  if (!override) return native;
  assertAllowedHost(override);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(override) && !native)
    throw new Error('Invalid shell sender name.');
  return native ?? 'human:' + override;
}

async function main() {
  const raw = process.argv.slice(2);
  if (!raw.length || raw[0] === 'help' || raw[0] === '--help' || raw[0] === '-h') return console.log(usage);
  if (raw[0] === '--version') raw[0] = 'version';
  assertAllowedRuntime();
  if (raw[0] === '_hermes-mailbox') {
    await import('../integrations/hosts/hermes-sidecar.mjs');
    return;
  }
  if (raw[0] === 'lan') {
    const { lanCommand } = await import('../integrations/lan/index.mjs');
    return lanCommand(raw.slice(1));
  }
  if (raw[0] === 'agy') {
    const { agyCommand } = await import('../integrations/hosts/agy.mjs');
    const result = await agyCommand(raw.slice(1));
    if (result) out(result);
    return;
  }
  if (raw[0] === 'cmux') {
    const { cmuxCommand } = await import('../integrations/hosts/cmux.mjs');
    const result = await cmuxCommand(raw.slice(1));
    if (result) out(result);
    return;
  }
  const {
    values: v,
    positionals: [command, ...args]
  } = parseArgs({ args: raw, options: flags, allowPositionals: true });
  jsonOutput = Boolean(v.json);
  const human = !v.json && (v.human || process.stdout.isTTY);
  if (v.help) return console.log(usage);
  const { version, doctor, installSkills, upgrade, codexHistory } = await import('../lib/maintenance.mjs');
  if (command === 'version' || raw[0] === '--version')
    return v.json ? out({ name: 'room', version }) : console.log(version);
  if (command === 'skill') {
    if (args.length !== 1 || args[0] !== 'install') throw new Error('Use room skill install.');
    return out(installSkills());
  }
  if (command === 'upgrade') {
    exact(args, 0);
    const check = Boolean(v.check || v.json);
    try { return out(await upgrade(check)); }
    catch(error) {
      if (!check) throw error;
      process.exitCode = 2;
      return out({name:'room',current:version,latest:null,update_available:null,error:error.message});
    }
  }
  if (command === 'codex-sessions') {
    exact(args, 0);
    return out(codexHistory(number(v.limit, 1)));
  }
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 19)) throw new Error('Room requires Node.js 22.19 or later.');
  const { Room } = await import('../lib/room.mjs');
  const { batchBody } = await import('../lib/channels.mjs');
  const room = new Room(source(v.as));
  try {
    const catalog = room.catalog;
    if (v.as && room.session !== 'human:' + v.as && catalog.resolve(v.as) !== room.session) {
      throw new Error('--as cannot replace a native session identity.');
    }
    switch (command) {
      case 'peers':
        exact(args, 0);
        return out(room.peers());
      case 'who':
      case 'sessions': {
        exact(args, 0);
        catalog.discoverCodex();
        await catalog.discoverGrok();
        const peers = catalog.list();
        if (v.lan) {
          const { remoteRoster } = await import('../integrations/lan/index.mjs');
          return out({ entries: peers, peers: await remoteRoster() });
        }
        if (human) {
          for (const p of peers)
            console.log(
              [p.self ? '*' : '-', p.name ?? p.id, p.status, ...(v.verbose ? [p.address, p.cwd] : [])]
                .map(terminal)
                .join(' ')
            );
          return;
        }
        return out(v.json ? { entries: peers } : peers);
      }
      case 'whoami':
        exact(args, 0);
        return out(catalog.self());
      case 'join':
        exact(args, 0);
        return out({ address: room.session });
      case 'rename':
        exact(args, v.clear ? 0 : 1);
        return out(catalog.rename(args[0], v));
      case 'notify-when-idle':
        exact(args, 1);
        return out(await catalog.subscribe(args[0]));
      case 'activity':
        exact(args, 1);
        if (v.endpoint || v['turn-id']) {
          if (args[0] !== 'busy' || !v.endpoint || !v['turn-id'])
            throw new Error('Use activity busy --endpoint <url> --turn-id <id>.');
          return out(await room.reportTurn({ endpoint: v.endpoint, turnId: v['turn-id'] }));
        }
        if (args[0] === 'idle' && room.session.startsWith('codex:')) await room.reportTurn(null);
        return out(await catalog.activity(args[0]));
      case 'doctor':
        exact(args, 0);
        return out(doctor(room, v.fix));
      case 'stats':
        if (args.length > 1) throw new Error(usage);
        return out(room.channels.stats(args[0]));
      case 'inbox':
        exact(args, 0);
        return out(v.json ? room.channels.inbox() : room.inbox());
      case 'take':
        exact(args, 0);
        return out(room.take());
      case 'read': {
        exact(args, 1);
        if (!v.channel && !v.peek && v.since === undefined) {
          try {
            return out(room.read(args[0]));
          } catch (error) {
            if (error.message !== 'Message not found in this session.') throw error;
          }
        }
        const rows = room.channels.read(args[0], { since: number(v.since, 0), peek: v.peek });
        if (human) {
          for (const row of rows) showPost(row, v['include-self']);
          return;
        }
        return out(rows);
      }
      case 'watch': {
        exact(args, 1);
        const controller = new AbortController();
        const stop = () => controller.abort();
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        try {
          for await (const row of room.channels.watch(args[0], {
            since: number(v.since, 0),
            intervalMs: number(v['interval-ms'], 50),
            signal: controller.signal
          }))
            human ? showPost(row, v['include-self']) : out(row);
        } finally {
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
        }
        return;
      }
    }
    if (!['send', 'dm', 'reply'].includes(command)) throw new Error(usage);
    if (!args.length || (v.batch ? args.length !== 1 : args.length < 2)) throw new Error(usage);
    if (v['no-wake'] && v['notify-when-idle'])
      throw new Error('A silent message cannot request an idle notification.');
    let [target, ...parts] = args;
    if (target.startsWith('surface:')) {
      const { resolveCmuxTarget } = await import('../integrations/hosts/cmux.mjs');
      target = await resolveCmuxTarget(target);
      if (!target) throw new Error('Unregistered cmux surface.');
    }
    const batch = v.batch ? batchBody(v.batch) : null;
    const body = batch?.body ?? parts.join(' ');
    const opts = {
      id: v.id,
      noWake: Boolean(v['no-wake']),
      notifyWhenIdle: Boolean(v['notify-when-idle']),
      batchItems: batch?.items
    };
    const direct = command === 'dm' || (command === 'send' && target.includes(':'));
    const remote = direct && target.includes('@') && !target.startsWith('lan:') && !v.local;
    if (remote && v['notify-when-idle']) throw new Error('Remote idle subscriptions are unavailable.');
    if ((command !== 'send' || direct) && (v['reply-to'] !== undefined || v.codex || v['codex-source']))
      throw new Error('Channel addressing options require send <channel>.');
    if (v['codex-source']) {
      const src = catalog.resolve(v['codex-source']);
      if (!src || src !== room.session) throw new Error('Select the current Codex source session.');
    }
    let result, wake;
    if (remote) {
      const { remoteDm } = await import('../integrations/lan/index.mjs');
      result = await remoteDm(room, target, body, opts);
      wake = result.wake ?? wakeState(result);
    } else if (direct || command === 'reply') {
      let to = direct ? catalog.resolve(target) : null;
      if (direct && (!to || !room.peers().includes(to)) && /^(?:codex[-:]|[a-f0-9]{8}-)/i.test(target)) {
        catalog.discoverCodex();
        to = catalog.resolve(target);
      }
      if (direct && (!to || !room.peers().includes(to)) && /^grok[-:]/i.test(target)) {
        await catalog.discoverGrok();
        to = catalog.resolve(target);
      }
      if (direct && !to) throw new Error('Unknown recipient: ' + target);
      if (v['notify-when-idle'] && direct && to === room.session)
        throw new Error('Choose another session for idle notifications.');
      if (command === 'dm' && target.includes(':') && !target.startsWith('lan:')) {
        result = await room.parkDm(to,body,v.id,opts);
      } else {
        result = direct ? await room.send(to, body, v.id, opts) : await room.reply(target, body, v.id, opts);
      }
      wake = wakeState(result);
    } else {
      const extraTargets = [];
      if (v.codex) {
        const dest = catalog.resolve(v.codex);
        if (!dest?.startsWith('codex:')) throw new Error('Unknown Codex target.');
        extraTargets.push(dest);
      }
      result = await room.channels.send(target, body, {
        ...opts,
        replyTo: number(v['reply-to'], 1),
        extraTargets
      });
      wake = worst([
        ...result.deliveries.map(wakeState),
        ...(!v['no-wake'] && result.unmatched?.length ? ['failed'] : []),
        ...(v['no-wake'] ? ['skipped'] : [])
      ]);
    }
    const exit = wake === 'unknown' ? 3 : wake === 'failed' ? 2 : 0;
    process.exitCode = exit;
    if (v.json)
      out({
        ...result,
        v: 1,
        command,
        stored: result.stored === undefined ? true : result.stored,
        wake,
        exit,
        lines: [result.detail ?? wake]
      });
    else out(result);
  } finally {
    room.close();
  }
}
main().catch((error) => {
  const receipt = error.stored === true ? { id: error.id, channel: error.channel, seq: error.seq } : null;
  const exit = receipt ? 3 : 1;
  if (jsonOutput || process.argv.includes('--json'))
    out({
      v: 1,
      stored: Boolean(receipt),
      ...receipt,
      ...(receipt ? { wake: 'unknown' } : {}),
      error: error.message,
      exit,
      lines: []
    });
  else console.error(error.message);
  process.exitCode = exit;
});
