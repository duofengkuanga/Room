#!/usr/bin/env node
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { currentSession, assertAllowedHost, assertAllowedRuntime } from '../lib/identity.mjs';
import { formatActivity, formatHistory, formatIdentity, formatIdleNotice, formatLeave, formatPeers, formatRoster } from '../lib/session-output.mjs';
import { commandHelp, usage } from '../lib/cli-help.mjs';
import { outputMode, singleLine } from '../lib/terminal-output.mjs';
import { formatSkillInstall, formatUpgrade } from '../lib/maintenance-output.mjs';

const stringFlags = [
  'set',
  'agents',
  'id',
  'as',
  'batch',
  'reply-to',
  'since',
  'interval-ms',
  'timeout-ms',
  'limit',
  'codex',
  'codex-source',
  'endpoint',
  'turn-id'
];
const boolFlags = [
  'pick',
  'csv',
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
  'apply',
  'channel'
];
const flags = Object.fromEntries([
  ...stringFlags.map((k) => [k, { type: 'string' }]),
  ...boolFlags.map((k) => [k, { type: 'boolean' }])
]);
flags.help.short = 'h';
const out = (value) => console.log(JSON.stringify(value));
function exact(args, n) {
  if (args.length !== n) throw new Error(usage);
}
function requireRoomRuntime() {
  if (process.versions.bun) return;
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 19)) throw new Error('Room requires Node.js 22.19 or later.');
}
function number(value, min) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min) throw new Error('Invalid numeric option: ' + value);
  return n;
}
function source(override) {
  const native = currentSession();
  if (!override) return native;
  assertAllowedHost(override);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(override) && !native)
    throw new Error('Invalid shell sender name.');
  return native ?? 'human:' + override;
}

const raw = process.argv.slice(2);
const endOptions = raw.indexOf('--');
const beforeEnd = endOptions < 0 ? raw : raw.slice(0, endOptions);
let errorMode = outputMode({json:beforeEnd.includes('--json'), human:beforeEnd.includes('--human')});
let invoked = raw[0];
let shellName;

function showHelp(name, json = false) {
  const text = name ? commandHelp(name) : usage;
  if (!text) throw new Error('未识别的命令 ' + name);
  return json ? out({usage:text}) : console.log(text);
}

async function main() {
  if (!raw.length || raw[0] === '--help' || raw[0] === '-h') return showHelp(undefined, errorMode === 'json');
  if (raw[0] === 'help') return showHelp(raw.slice(1).find(arg => !arg.startsWith('-')), errorMode === 'json');
  // Subcommands use their own parsers. Leave literal arguments after -- in place.
  const leading = raw.findIndex(arg => !['--json', '--human', '--verbose'].includes(arg));
  if (leading > 0 && ['agy', 'cmux', 'gate', 'lan', 'lark', 'spawn', 'spawned', 'unwatch', 'peek'].includes(raw[leading])) {
    const display = raw.splice(0, leading);
    const stop = raw.indexOf('--');
    raw.splice(stop < 0 ? raw.length : stop, 0, ...display);
    invoked = raw[0];
  }
  if (raw[0] === '--version') raw[0] = 'version';
  assertAllowedRuntime();
  if (raw[0] === '_hermes-mailbox') {
    requireRoomRuntime();
    await import('../integrations/hosts/hermes-sidecar.mjs');
    return;
  }
  if (raw[0] === '_spawn-run') {
    requireRoomRuntime();
    const { runSpawnRun } = await import('../lib/spawn.mjs');
    const code = await runSpawnRun(raw[1], raw[2]);
    process.exitCode = code;
    return;
  }
  if (raw[0] === 'spawn') {
    requireRoomRuntime();
    const { spawnCommand } = await import('../lib/spawn.mjs');
    return spawnCommand(raw.slice(1));
  }
  if (raw[0] === 'spawned') {
    requireRoomRuntime();
    const { spawnedCommand } = await import('../lib/spawn.mjs');
    return spawnedCommand(raw.slice(1));
  }
  if (raw[0] === 'unwatch') {
    requireRoomRuntime();
    const { unwatchSpawnCommand } = await import('../lib/spawn.mjs');
    return unwatchSpawnCommand(raw.slice(1));
  }
  if (raw[0] === 'peek') {
    requireRoomRuntime();
    const { peekCommand } = await import('../lib/peek.mjs');
    return peekCommand(raw.slice(1));
  }
  if (raw[0] === 'lan') {
    requireRoomRuntime();
    const { lanCommand } = await import('../integrations/lan/index.mjs');
    return lanCommand(raw.slice(1));
  }
  if (raw[0] === 'gate') {
    requireRoomRuntime();
    const { gateCommand } = await import('../lib/gate.mjs');
    return gateCommand(raw.slice(1));
  }
  if (raw[0] === 'lark') {
    requireRoomRuntime();
    const { larkCommand } = await import('../integrations/lark/index.mjs');
    return larkCommand(raw.slice(1));
  }
  if (raw[0] === 'agy') {
    requireRoomRuntime();
    const { agyCommand } = await import('../integrations/hosts/agy.mjs');
    return agyCommand(raw.slice(1), true);
  }
  if (raw[0] === 'cmux') {
    requireRoomRuntime();
    const { cmuxCommand } = await import('../integrations/hosts/cmux.mjs');
    return cmuxCommand(raw.slice(1), true);
  }
  const {
    values: v,
    positionals: [command, ...args]
  } = parseArgs({ args: raw, options: flags, allowPositionals: true });
  errorMode = outputMode(v);
  const human = errorMode === 'human';
  invoked = command;
  shellName = v.as;
  if (v.help || command === 'help') return showHelp(command === 'help' ? args[0] : command, v.json);
  if (v.apply && command !== 'upgrade') throw new Error('--apply requires room upgrade.');
  if (v['timeout-ms'] !== undefined && command !== 'wait') throw new Error('--timeout-ms requires room wait.');
  if ((v.csv || v.pick || v.set !== undefined) && command !== 'agents') throw new Error('--csv, --pick and --set require room agents.');
  if (v.agents !== undefined && command !== 'skill') throw new Error('--agents requires room skill install.');
  if (command === 'agents') {
    exact(args, 0);
    requireRoomRuntime();
    const { agentsCommand } = await import('../lib/agents-ui.mjs');
    return agentsCommand(v);
  }
  const { version, doctor, degradedDoctor, checkPermissionsAt, installSkills, upgrade, codexHistory } = await import('../lib/maintenance.mjs');
  if (command === 'version')
    return v.json ? out({ name: 'room', version }) : console.log(human ? 'Room ' + version + ' · Apple Silicon' : version);
  if (command === 'skill') {
    if (args.length !== 1 || args[0] !== 'install') throw new Error('Use room skill install.');
    requireRoomRuntime();
    const files = installSkills(v.agents);
    if (!human) return out(files);
    const { agentLabels } = await import('../lib/agents-ui.mjs');
    return console.log(formatSkillInstall(files, agentLabels));
  }
  if (command === 'upgrade') {
    exact(args, 0);
    if (v.check && v.apply) throw new Error('Choose --check or --apply.');
    const check = Boolean(v.check || (v.json && !v.apply));
    try {
      const result = await upgrade(check);
      if (!check && result.updated) {
        try {
          installSkills();
          result.skills_refreshed = true;
        } catch {}
      }
      return human ? console.log(formatUpgrade(result)) : out(result);
    }
    catch(error) {
      if (!check) throw error;
      process.exitCode = 2;
      const result = {name:'room',current:version,latest:null,update_available:null,error:error.message};
      return human ? console.error(formatUpgrade(result)) : out(result);
    }
  }
  if (command === 'codex-sessions') {
    exact(args, 0);
    const history = codexHistory(number(v.limit, 1));
    return human ? console.log(formatHistory(history)) : out(history);
  }
  requireRoomRuntime();
  if (command === 'doctor') {
    exact(args, 0);
    const home = process.env.ROOM_HOME || join(homedir(), '.room');
    const prePerm = v.fix && isAbsolute(home) ? checkPermissionsAt(home, true) : null;
    const { Room } = await import('../lib/room.mjs');
    let report;
    let room;
    try {
      room = new Room(source(v.as), home);
      report = await doctor(room, v.fix, { permissionsFixed: Boolean(prePerm?.fixed) });
    } catch (error) {
      if (!/controlled by the current user|private database file/i.test(error.message)) throw error;
      report = degradedDoctor(home, error, v.fix);
    } finally {
      room?.close();
    }
    if (!human) return out(report);
    const { formatDoctor } = await import('../lib/doctor-output.mjs');
    return console.log(formatDoctor(report));
  }
  const { Room } = await import('../lib/room.mjs');
  const { batchBody } = await import('../lib/channels.mjs');
  const { classifyDeliveryExit, wakeState } = await import('../lib/delivery-sink.mjs');
  const messages = human && ['send', 'dm', 'reply', 'take', 'read', 'inbox', 'watch', 'wait', 'stats'].includes(command)
    ? await import('../lib/message-output.mjs') : null;
  const isLeave = command === 'leave' || command === 'unregister';
  const session = source(v.as);
  const room = new Room(isLeave ? null : session);
  try {
    const catalog = room.catalog;
    if (v.as) {
      const own = isLeave ? (session ? catalog.resolve(session) : null) : room.session;
      if (own && own !== 'human:' + v.as && catalog.resolve(v.as) !== own) {
        throw new Error('--as cannot replace a native session identity.');
      }
    }
    switch (command) {
      case 'peers':
        exact(args, 0);
        return human ? console.log(formatPeers(catalog.list(), v.verbose)) : out(room.peers());
      case 'who':
      case 'sessions': {
        exact(args, 0);
        const peers = await catalog.discover();
        if (v.lan) {
          const { remoteRoster } = await import('../integrations/lan/index.mjs');
          const devices = await remoteRoster();
          return human ? console.log(formatRoster(peers, devices, v.verbose)) : out({ entries: peers, peers: devices });
        }
        if (human) return console.log(formatRoster(peers, undefined, v.verbose));
        return out(v.json ? { entries: peers } : peers);
      }
      case 'whoami': {
        exact(args, 0);
        const peer = catalog.self();
        return human ? console.log(formatIdentity(peer, '当前会话', true)) : out(peer);
      }
      case 'join':
        exact(args, 0);
        if (human) return console.log(formatIdentity(catalog.self(), '会话已登记'));
        return out({ address: room.session });
      case 'leave':
      case 'unregister': {
        if (args.length > 1) throw new Error(usage);
        if (!args.length && !session) {
          throw new Error('Specify a session address or alias, or run inside a session.');
        }
        const result = args.length
          ? await catalog.leave(args[0])
          : await catalog.leave(session, { explicit: false });
        return human ? console.log(formatLeave(result)) : out(result);
      }
      case 'rename': {
        exact(args, v.clear ? 0 : 1);
        const peer = catalog.rename(args[0], v);
        return human ? console.log(formatIdentity(peer, v.clear ? '已清除会话别名' : '已设置会话别名')) : out(peer);
      }
      case 'notify-when-idle': {
        exact(args, 1);
        const notice = await catalog.subscribe(args[0]);
        return human ? console.log(formatIdleNotice(notice)) : out(notice);
      }
      case 'activity': {
        exact(args, 1);
        let result;
        if (v.endpoint || v['turn-id']) {
          if (args[0] !== 'busy' || !v.endpoint || !v['turn-id'])
            throw new Error('Use activity busy --endpoint <url> --turn-id <id>.');
          result = room.reportTurn({ endpoint: v.endpoint, turnId: v['turn-id'] });
        } else result = await catalog.activity(args[0]);
        return human ? console.log(formatActivity(result)) : out(result);
      }
      case 'stats': {
        if (args.length > 1) throw new Error(usage);
        const stats = room.channels.stats(args[0]);
        return human ? console.log(messages.formatStats(stats, args[0])) : out(stats);
      }
      case 'inbox':
        exact(args, 0);
        if (human) return console.log(messages.formatInbox(room.channels.inbox({preview:true}), v.verbose));
        return out(v.json ? room.channels.inbox() : room.inbox());
      case 'take': {
        exact(args, 0);
        const taken = room.take();
        return human ? console.log(messages.formatMessage(taken, true, v.verbose)) : out(taken);
      }
      case 'wait': {
        exact(args, 1);
        const result = await room.waitReply(args[0], { timeoutMs: number(v['timeout-ms'], 0) });
        if (!human) return out(result);
        if (result.message) return console.log(messages.formatMessage(result.message, true, v.verbose));
        if (result.status === 'timeout') return console.log('等待超时，后续回信仍按原方式投递。');
        const label = {
          already_claimed: '已领取过此回信', queued: '回信已入队', submitted: '回信已交给宿主',
          unknown: '投递结果未知，请勿重发', unavailable: '投递入口不可用', skipped: '已跳过唤醒',
        }[result.status] ?? '未领取回信';
        return console.log(label + '  ' + singleLine(result.id));
      }
      case 'read': {
        exact(args, 1);
        if (session && !v.channel && !v.peek && v.since === undefined) {
          try {
            const message = room.read(args[0]);
            return human ? console.log(messages.formatMessage(message, false, v.verbose)) : out(message);
          } catch (error) {
            if (error.code !== 'ROOM_MESSAGE_NOT_FOUND') throw error;
          }
        }
        const rows = room.channels.read(args[0], { since: number(v.since, 0), peek: v.peek });
        if (human) {
          if (!rows.length) return console.log('频道 #' + singleLine(args[0]) + ' 暂无新消息。');
          for (const row of rows) console.log(messages.formatPost(row, v['include-self']));
          return;
        }
        return out(rows);
      }
      case 'watch': {
        exact(args, 1);
        if (/^(?:om|oc|ou)_[A-Za-z0-9_]+$/.test(args[0])) {
          const hint = args[0].startsWith('ou_')
            ? `room lark watch --user ${args[0]}`
            : `room lark watch ${args[0]}`;
          throw new Error(`「${args[0]}」是飞书 ID。room watch 仅用于前台跟踪 Room 本地频道，订阅飞书消息请运行：${hint}`);
        }
        const controller = new AbortController();
        const stop = () => controller.abort();
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        try {
          if (human) console.error('跟踪 #' + singleLine(args[0]) + ' · 按 Ctrl-C 结束。');
          for await (const row of room.channels.watch(args[0], {
            since: number(v.since, 0),
            intervalMs: number(v['interval-ms'], 50),
            signal: controller.signal
          }))
            human ? console.log(messages.formatPost(row, v['include-self'], true)) : out(row);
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
      target = resolveCmuxTarget(target);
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
      if (!src?.startsWith('codex:') || src !== room.session) throw new Error('Select the current Codex source session.');
    }
    let result;
    if (remote) {
      const { remoteDm } = await import('../integrations/lan/index.mjs');
      result = await remoteDm(room, target, body, opts);
    } else if (command === 'reply') {
      result = await room.reply(target, body, v.id, opts);
    } else if (command === 'dm') {
      result = await room.dm(target, body, v.id, opts);
    } else if (direct) {
      const to = await catalog.resolveDirect(target);
      if (v['notify-when-idle'] && to === room.session)
        throw new Error('Choose another session for idle notifications.');
      result = await room.send(to, body, v.id, opts);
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
    }
    const wake = wakeState(result.wake ?? result.delivery);
    const exit = classifyDeliveryExit(wake);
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
    else if (human) console.log(messages.formatReceipt(result, {
      target, parentId:command === 'reply' ? target : undefined, quiet:v['no-wake'], as:v.as, batchItems:batch?.items, verbose:v.verbose
    }));
    else out(result);
  } finally {
    room.close();
  }
}
main().catch(async (error) => {
  const receipt = error.stored === true ? { id: error.id, channel: error.channel, seq: error.seq } : null;
  const exit = receipt ? 3 : 1;
  const mode = error.roomOutputMode ?? errorMode;
  if (mode === 'json')
    out({
      v: 1,
      stored: Boolean(receipt),
      ...receipt,
      ...(receipt ? { wake: 'unknown' } : {}),
      error: error.message,
      exit,
      lines: []
    });
  else if (mode === 'human') {
    if (receipt) {
      const { readHint } = await import('../lib/message-output.mjs');
      console.error(['消息已保存 · 投递结果未知', '消息  ' + singleLine(receipt.id),
        '频道  ' + singleLine(receipt.channel) + '  #' + singleLine(receipt.seq),
        readHint(receipt, shellName, true)].join('\n'));
    } else {
      const help = commandHelp(invoked);
      const reason = error.message === usage ? (help ? '命令参数不完整或不匹配' : '未识别的命令 ' + singleLine(invoked)) : singleLine(error.message);
      const next = /^(Ambiguous |Unknown (?:recipient|session)|No other active session matches)/i.test(error.message)
        ? '查看候选  room who --verbose' : '用法  room help' + (help ? ' ' + invoked : '');
      console.error('Room 命令失败\n原因  ' + reason + '\n' + next);
    }
  } else console.error(process.stderr.isTTY ? singleLine(error.message) : error.message);
  process.exitCode = exit;
});
