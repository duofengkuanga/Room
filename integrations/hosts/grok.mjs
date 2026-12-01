// Adapted from Open Cross-session src/grok.ts, Copyright (c) 2026 leeguooooo (MIT; see ../lan/LICENSE.upstream).
// Grok Build leader protocol v1: only resident local sessions; UI retains approval and cancellation.
import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { envelope } from '../../lib/delivery.mjs';

const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const MAX_FRAME = 4 * 1024 * 1024;
const GROK_EXECUTABLE = /^grok(?:-\d[^/]*)?$/;

function owned(path, type) {
  const stat = lstatSync(path);
  return !stat.isSymbolicLink() && (process.platform === 'win32' || (stat.uid === process.getuid() && !(stat.mode & 0o022))) &&
    (type === 'dir' ? stat.isDirectory() : type === 'socket' ? stat.isSocket() : stat.isFile() && stat.size <= 32);
}

function isGrokProcess(pid) {
  if (process.platform === 'linux') {
    // Linux comm is a mutable task label, often "MainThread" for a Node-backed fixture.
    // procfs reports the executable that was actually loaded and the kernel-assigned effective UID.
    const proc = '/proc/' + pid;
    const uid = /^Uid:\s+\d+\s+(\d+)\s+/m.exec(readFileSync(proc + '/status','utf8'));
    return Boolean(uid) && Number(uid[1]) === process.getuid() &&
      GROK_EXECUTABLE.test(basename(readlinkSync(proc + '/exe')));
  }
  const ps = spawnSync('ps',['-p',String(pid),'-o','uid=,comm='],{encoding:'utf8',timeout:1000});
  const match = ps.stdout?.trim().match(/^(\d+)\s+(.+)$/);
  return Boolean(match) && Number(match[1]) === process.getuid() && GROK_EXECUTABLE.test(basename(match[2]));
}

export function findGrokLeaders(env = process.env) {
  const windows = process.platform === 'win32';
  if (windows ? !process.versions.bun : !process.getuid) return [];
  const root = env.GROK_HOME || join(homedir(), '.grok');
  const paths = new Set();
  try {
    if (owned(root, 'dir')) for (const name of readdirSync(root)) {
      if (/^leader(?:-[A-Za-z0-9._-]+)?\.lock$/.test(name)) paths.add(join(root, name.slice(0,-5) + '.sock'));
    }
  } catch { /* No local leader. */ }
  if (env.GROK_LEADER_SOCKET) paths.add(env.GROK_LEADER_SOCKET);
  const leaders = [];
  for (const path of paths) {
    try {
      if (!isAbsolute(path) || !path.endsWith('.sock')) continue;
      const lock = path.slice(0,-5) + '.lock';
      if (!owned(dirname(path),'dir') || !owned(lock,'lock') || (!windows && !owned(path,'socket'))) continue;
      const pid = Number(readFileSync(lock,'utf8').trim());
      if (!Number.isSafeInteger(pid) || pid <= 1) continue;
      if (!windows && !isGrokProcess(pid)) continue;
      leaders.push({path,pid});
    } catch { /* Concurrent leader shutdown. */ }
  }
  return leaders;
}

async function* packets(socket) {
  let pending = Buffer.alloc(0);
  for await (const bytes of socket) {
    pending = Buffer.concat([pending,bytes]);
    while (pending.length >= 4) {
      const length = pending.readUInt32BE();
      if (length > MAX_FRAME) throw new Error('Oversize Grok frame.');
      if (pending.length < length + 4) break;
      const packet = JSON.parse(pending.subarray(4,length + 4).toString('utf8'));
      pending = pending.subarray(length + 4);
      yield packet;
    }
  }
}

class Leader {
  constructor(socket, timeoutMs) {
    this.socket = socket;
    this.stream = packets(this.socket);
    this.timeoutMs = timeoutMs;
    this.nextId = 0;
  }

  close() { this.socket.destroy(); }

  write(packet) {
    const body = Buffer.from(JSON.stringify(packet));
    if (body.length > MAX_FRAME) throw new Error('Oversize Grok message.');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    this.socket.write(Buffer.concat([length,body]));
  }

  async receive(match) {
    const timer = setTimeout(() => this.socket.destroy(new Error('Grok leader timeout.')),this.timeoutMs);
    try {
      for (;;) {
        const {done,value} = await this.stream.next();
        if (done || ['error','shutdown','shutting_down'].includes(value?.type)) throw new Error('Grok leader closed.');
        const result = match(value);
        if (result !== undefined) return result;
      }
    } finally { clearTimeout(timer); }
  }

  async register() {
    this.write({type:'register',client_type:'room',mode:'stdio',capabilities:{}});
    let registered = false;
    await this.receive(packet => {
      if (packet.type === 'registered') {
        if (packet.leader_protocol_version !== 1) throw new Error('Unsupported Grok leader protocol.');
        registered = true;
        if (packet.ready !== false) return true;
      }
      if (packet.type === 'leader_ready' && registered) return true;
    });
  }

  async call(method, params, onNotify) {
    const id = ++this.nextId;
    this.write({type:'acp',payload:JSON.stringify({jsonrpc:'2.0',id,method,params})});
    return this.receive(packet => {
      if (packet.type !== 'acp') return;
      const rpc = JSON.parse(packet.payload);
      if (rpc.method) {
        // Incoming requests (including approvals) remain with the existing UI.
        if (rpc.id === undefined && onNotify) return onNotify(rpc);
        return;
      }
      if (rpc.id !== id) return;
      if (rpc.error) {
        const error = new Error('Grok rejected RPC.');
        error.rejected = [-32600,-32601,-32602].includes(rpc.error.code);
        throw error;
      }
      return {response:rpc.result};
    });
  }

  async sessions() {
    const reply = (await this.call('_x.ai/sessions/list',{})).response;
    if (!Array.isArray(reply?.result?.sessions) || reply.error) throw new Error('Grok roster unavailable.');
    return reply.result.sessions.filter(s => s && UUID.test(s.sessionId) && s.origin?.kind === 'local' &&
      s.resident === true && typeof s.cwd === 'string' && ['idle','working','needs_input'].includes(s.activity))
      .map(s => ({id:s.sessionId.toLowerCase(),cwd:s.cwd,status:s.activity,
        title:typeof s.title === 'string' ? s.title.replace(/[\x00-\x1f\x7f-\x9f]/g,' ').slice(0,96) : null}));
  }

  async prompt(sessionId, text) {
    const promptId = randomUUID();
    const reply = await this.call('session/prompt',{sessionId,prompt:[{type:'text',text}],
      _meta:{promptId,clientIdentifier:'room',sendNow:false}},rpc => {
      const p = rpc.params;
      if (!['x.ai/queue/changed','_x.ai/queue/changed'].includes(rpc.method) || p?.sessionId !== sessionId) return;
      if (p.runningPromptId === promptId) return {delivery:'submitted'};
      if (Array.isArray(p.entries) && p.entries.some(e => e?.id === promptId)) return {delivery:'queued'};
    });
    if (reply.delivery) return reply.delivery;
    if (reply.response?._meta?.promptId === promptId && reply.response.stopReason === 'end_turn') return 'submitted';
    throw new Error('Grok did not confirm the exact prompt.');
  }
}

async function inspect(options, visit) {
  const leaders = [];
  const sessions = new Map();
  try {
    const candidates = findGrokLeaders(options.env || process.env);
    for (const candidate of candidates) {
      const socket = process.platform === 'win32'
        ? await (await import('./grok-win.mjs')).connectWindowsGrok(candidate)
        : connect(candidate.path);
      const leader = new Leader(socket,options.timeoutMs ?? 4000);
      leaders.push(leader);
      await leader.register();
      for (const session of await leader.sessions()) {
        // Repeated IDs are ambiguous, even when both entries came from the same leader.
        sessions.set(session.id, sessions.has(session.id) ? null : {session, leader});
      }
    }
    return await visit(sessions);
  } finally { for (const leader of leaders) leader.close(); }
}

export async function listGrokSessions(options = {}) {
  try {
    return await inspect(options, entries => ({
      sessions: [...entries.values()].filter(Boolean).map(entry => entry.session),
    }));
  } catch { return {sessions:[],reason:'Grok leader session discovery unavailable.'}; }
}

export async function deliverGrok(message, options = {}) {
  const id = message.recipient.slice('grok:'.length).toLowerCase();
  if (!UUID.test(id)) return {delivery:'unavailable',detail:'Grok requires a full session UUID.'};
  if (message.sender === message.recipient) return {delivery:'skipped',detail:'Skipped self-wake.'};
  try {
    return await inspect(options, async entries => {
      const target = entries.get(id);
      if (!target) return {delivery:'unavailable',detail:'No unique local resident Grok session.'};
      try {
        const delivery = await target.leader.prompt(id,envelope(message));
        return {delivery,detail:'Grok confirmed admission for the exact Room prompt.'};
      } catch (error) {
        return {delivery:error.rejected ? 'unavailable' : 'unknown',
          detail:error.rejected ? 'Grok rejected the prompt.' : 'No confirmed Grok admission; do not resend.'};
      }
    });
  } catch { return {delivery:'unavailable',detail:'Grok leader unavailable.'}; }
}
