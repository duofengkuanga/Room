import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';
import openCode from '../integrations/hosts/opencode.mjs';
import { Room } from '../lib/room.mjs';
import {
  agyEndpointsPath,
  deliverAntigravity,
  parseLoopbackAddress,
  registerAntigravityEndpoint
} from '../integrations/hosts/agy-session.mjs';
import { stripHostSessionEnv } from '../lib/identity.mjs';

const run = promisify(execFile);
async function eventually(fn) {
  for (let i=0; i<150; i++) {
    const value = await fn();
    if (value) return value;
    await sleep(40);
  }
  assert.fail('Timed out waiting for fixture');
}

test('Antigravity interactive windows register loopback endpoints and deliver live wakes via agentapi', async t => {
  const home = mkdtempSync(join(tmpdir(), 'room-agy-window-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  assert.equal(parseLoopbackAddress('192.168.1.5:62377'), null);
  assert.equal(parseLoopbackAddress('example.com:62377'), null);
  assert.deepEqual(parseLoopbackAddress('localhost:62377'), { host: 'localhost', port: 62377, raw: 'localhost:62377' });
  assert.deepEqual(parseLoopbackAddress('[::1]:62377'), { host: '::1', port: 62377, raw: '[::1]:62377' });

  const conversationId = '11111111-1111-4111-8111-111111111111';
  const target = 'antigravity:' + conversationId;

  // Non-loopback endpoints are refused
  assert.equal(
    registerAntigravityEndpoint(target, home, {
      ANTIGRAVITY_CONVERSATION_ID: conversationId,
      ANTIGRAVITY_LS_ADDRESS: '10.0.0.8:62377',
      ANTIGRAVITY_CSRF_TOKEN: 'secret-token'
    }),
    false
  );

  // Without a registered endpoint, delivery parks cleanly
  const parked = await deliverAntigravity({ id: 'm-0', sender: 'studio:sender', recipient: target, body: 'hello' }, { home });
  assert.equal(parked.delivery, 'parked');

  // Fake agy CLI verifying exact agentapi send-message invocation and minimal env
  const fakeAgy = join(home, 'agy');
  const logFile = join(home, 'agentapi.jsonl');
  writeFileSync(
    fakeAgy,
    [
      '#!' + process.execPath,
      "const fs = require('node:fs');",
      'const args = process.argv.slice(2);',
      'fs.appendFileSync(' + JSON.stringify(logFile) + ', JSON.stringify({ args, ls: process.env.ANTIGRAVITY_LS_ADDRESS, csrf: process.env.ANTIGRAVITY_CSRF_TOKEN, leaked: process.env.ANTIGRAVITY_CONVERSATION_ID ?? null }) + "\\n");',
      'if (args.join(" ").includes("OFFLINE_NOW")) {',
      '  console.log(JSON.stringify({ response: {}, error: "rpc error: code = Unavailable desc = connection refused" }));',
      '  process.exit(1);',
      '}',
      'console.log(JSON.stringify({ response: { sendMessage: { recipientId: args.at(-2), content: args.at(-1) } } }));'
    ].join('\n'),
    { mode: 0o700 }
  );

  const registered = registerAntigravityEndpoint(
    target,
    home,
    {
      ANTIGRAVITY_CONVERSATION_ID: conversationId,
      ANTIGRAVITY_LS_ADDRESS: 'localhost:62377',
      ANTIGRAVITY_CSRF_TOKEN: 'tok_test_123',
      ANTIGRAVITY_AGENTAPI_EXE: fakeAgy
    },
    home
  );
  assert.equal(registered, true);
  assert.equal(statSync(agyEndpointsPath(home)).mode & 0o077, 0);

  const env = stripHostSessionEnv(process.env, { ROOM_AGY_BIN: fakeAgy, ROOM_HOME: home });
  const live = await deliverAntigravity(
    { id: 'm-1', sender: 'studio:sender', recipient: target, body: 'live wake body' },
    { home, env }
  );
  assert.equal(live.delivery, 'submitted');

  const recorded = JSON.parse(readFileSync(logFile, 'utf8').trim());
  assert.equal(recorded.args[0], 'agentapi');
  assert.equal(recorded.args[1], 'send-message');
  assert.equal(recorded.args.at(-2), conversationId);
  assert.match(recorded.args.at(-1), /live wake body/);
  assert.equal(recorded.ls, 'localhost:62377');
  assert.equal(recorded.csrf, 'tok_test_123');
  assert.equal(recorded.leaked, null);

  // Connection refused prunes stale endpoint and reports unavailable
  const offline = await deliverAntigravity(
    { id: 'm-2', sender: 'studio:sender', recipient: target, body: 'OFFLINE_NOW' },
    { home, env }
  );
  assert.equal(offline.delivery, 'unavailable');
  assert.deepEqual(JSON.parse(readFileSync(agyEndpointsPath(home), 'utf8')), {});
});

test('OpenCode V2 registers exact observed sessions, isolates shell identity and queues each message once', async t => {
  const home = mkdtempSync(join(tmpdir(),'room-host-opencode-'));
  t.after(() => rmSync(home,{recursive:true,force:true}));
  const old = process.env.ROOM_HOME;
  process.env.ROOM_HOME = home;
  t.after(() => {
    if (old == null) delete process.env.ROOM_HOME; else process.env.ROOM_HOME = old;
  });
  const callbacks = new Map();
  const tool = { id:'shell', async execute(_input,context) {
    await sleep(context.sessionID === 'ses_A' ? 25 : 5);
    const event = { env:{} };
    callbacks.get('create.before')(event);
    return event.env.ROOM_SESSION;
  }};
  const native = [];
  const archived = new Set();
  let archiveChecked = false;
  let finishLookup;
  const events = new EventEmitter();
  const commands = new Map();
  const ctx = {
    command: { transform(edit) {
      edit({ add:command=>commands.set(command.name,command) });
      return { dispose:()=>commands.clear() };
    }},
    session: {
      get: ({sessionID}) => {
        if (sessionID === 'ses_unavailable') throw new Error('session lookup failed');
        if (sessionID === 'ses_pending') return new Promise(resolve => { finishLookup = resolve; });
        if (!archived.has(sessionID)) return { time:{}, directory:sessionID === 'ses_A' ? home : 'relative' };
        archiveChecked = true;
        return { time:{archived:1} };
      },
      prompt: async args => {
        native.push(args);
        return { sessionID:args.sessionID, delivery:args.sessionID==='ses_A'?'queue':'unknown' };
      },
      hook: (key,handler) => { callbacks.set(key,handler); return { dispose() {} }; },
    },
    tool: { transform(fn) {
      fn({ list:()=>[tool], update:(_id,apply)=>apply(tool) }); return { dispose() {} };
    }},
    shell: { hook:(key,handler)=>{ callbacks.set(key,handler); return { dispose() {} }; } },
    event: { async *subscribe({signal}) {
      while (!signal.aborted) {
        const event = await new Promise(resolve => {
          const abort = () => { events.removeListener('event',fire); resolve(null); };
          const fire = event => { signal.removeEventListener('abort',abort); resolve(event); };
          events.once('event',fire); signal.addEventListener('abort',abort,{once:true});
        });
        if (!event) return;
        yield event;
      }
    }},
  };
  const caller = new Room('test:sender',home);
  const entry = id => caller.catalog.list().find(row => row.address === id);
  const stop = await openCode.setup(ctx);
  try {
    await assert.rejects(callbacks.get('prompt')({sessionID:'ses_unavailable'}), /session lookup failed/);
    const command = commands.get('room');
    assert.ok(command);
    await command.execute({sessionID:'ses_A',prompt:{text:''},delivery:'queue'});
    const overview = native.shift();
    assert.equal(overview.sessionID,'ses_A');
    assert.match(overview.text,/Room 会话地址/);
    assert.deepEqual(overview.skills,[{id:'room'}]);
    const prompt = {text:'请 reviewer 帮我看 diff',skills:[{id:'room'}],files:[{uri:'file:///review.diff'}]};
    await command.execute({sessionID:'ses_B',prompt,delivery:'steer'});
    assert.deepEqual(native.shift(),{...prompt,sessionID:'ses_B',delivery:'steer'});
    const ids = await Promise.all(['ses_A','ses_B'].map(sessionID=>tool.execute({}, {sessionID})));
    assert.deepEqual(ids,['opencode:ses_A','opencode:ses_B']);
    assert.equal(entry(ids[0]).cwd, home);
    assert.equal(entry(ids[1]).cwd, null);
    assert.ok(ids.every(id => entry(id).status === 'available' && entry(id).pid === process.pid));
    const shell = new Room(ids[0],home);
    try {
      await shell.catalog.activity('busy',join(home, 'different'));
      assert.equal(entry(ids[0]).status, 'busy');
      assert.equal(entry(ids[0]).cwd, home);
      assert.equal(entry(ids[0]).pid, process.pid);
    } finally { shell.close(); }
    const one = await caller.send(ids[0], 'first');
    const two = await caller.send(ids[1], 'second');
    await eventually(()=>native.length===2 && caller.read(one.id).delivery==='queued');
    assert.equal(caller.read(two.id).delivery,'unknown');
    assert.deepEqual(native.map(a=>a.sessionID).sort(),['ses_A','ses_B']);
    assert.ok(native.every(a=>a.delivery==='queue' && a.metadata.source==='room' && a.text.includes('test:sender')));
    archived.add('ses_A');
    const pending = await caller.send(ids[0], 'archived before the event');
    await eventually(()=>archiveChecked);
    assert.equal(entry(ids[0]).status,'offline');
    const lateShell = new Room(ids[0],home);
    try {
      await lateShell.catalog.activity('idle',join(home, 'different'));
      assert.equal(entry(ids[0]).status, 'offline');
      assert.equal(entry(ids[0]).pid, null);
      assert.equal(entry(ids[0]).cwd, home);
    } finally { lateShell.close(); }
    assert.equal(caller.read(pending.id).delivery,'stored');
    events.emit('event',{ data:{sessionID:'ses_A'} });
    await sleep(100);
    const parked=await caller.send(ids[0],'archived');
    await sleep(500);
    assert.equal(caller.read(parked.id).delivery,'stored');
    assert.equal(native.length,2);
    const pendingLookup = callbacks.get('prompt')({sessionID:'ses_pending'});
    await stop();
    finishLookup({time:{},directory:home});
    await pendingLookup;
    assert.equal(entry('opencode:ses_pending'),undefined);
    assert.equal(entry(ids[1]).status,'offline');
  } finally {
    await stop();
    assert.equal(commands.size,0);
    caller.close();
  }
});

test('opt-in agy executes serial CLI turns, preserves a conversation, replies to the author and stops', async t => {
  const home = mkdtempSync(join(tmpdir(),'room-host-agy-'));
  const worker = fileURLToPath(new URL('../integrations/hosts/agy.mjs',import.meta.url));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const bin=join(home,'agy');
  writeFileSync(bin,[
    '#!'+process.execPath, "const fs=require('node:fs');",
    "fs.appendFileSync(process.env.ROOM_FAKE_LOG,JSON.stringify({args:process.argv.slice(2),session:process.env.ROOM_SESSION})+'\\n');",
    "const input=process.argv[process.argv.indexOf('-p')+1];",
    "if(input.includes('WAIT_FOR_STOP')) {",
    " const sub=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});",
    " fs.writeFileSync(process.env.ROOM_FAKE_PIDS,JSON.stringify([process.pid,sub.pid])); setInterval(()=>{},1000);",
    "} else { console.log(JSON.stringify({status:'SUCCESS',conversation_id:'12345678-aaaa-4bbb-8ddd-123456789abc',",
    " response:input.includes('LARGE_RESPONSE')?'文'.repeat(40000):'bounded reply'})); }",
  ].join('\n'),{mode:0o700});
  const log=join(home,'calls.jsonl');
  const pidfile=join(home,'fixture-pids.json');
  const env=stripHostSessionEnv(process.env,{ROOM_HOME:home,ROOM_AGY_BIN:bin,ROOM_FAKE_LOG:log,ROOM_FAKE_PIDS:pidfile});
  const cmd=async(...args)=>JSON.parse((await run(process.execPath,[worker,...args],{env})).stdout);
  let caller = new Room('test:caller',home);
  let pid;
  try {
    assert.equal((await cmd('status')).running,false);
    let db = caller.catalog.db;
    db.prepare('INSERT INTO agy_worker(slot,generation,pid,cwd,status) VALUES(1,?,?,?,?)')
      .run('old-generation', process.pid, home, 'working');
    assert.equal((await cmd('status')).pid, process.pid);
    caller.close();
    caller = null;
    try {
      assert.equal((await cmd('status')).running, false);
    } finally {
      caller = new Room('test:caller',home);
      db = caller.catalog.db;
    }
    const beforeProcess = new Date('2000-01-01T00:00:00Z');
    utimesSync(join(home, 'room.sqlite'), beforeProcess, beforeProcess);
    assert.equal((await cmd('status')).running, false);
    db.prepare('UPDATE agy_worker SET generation=?').run('reused-pid:0');
    assert.equal((await cmd('stop')).running, false);
    assert.equal(db.prepare('SELECT stopping FROM agy_worker').get().stopping, 0);
    const started=await cmd('start','--cwd',home,'--model=--human','--timeout','10');
    pid=started.pid;
    assert.equal(started.ready,true);
    assert.equal((await cmd('status')).pid,pid);
    await assert.rejects(cmd('start'),/already running/);
    const first=await caller.send('agy:receiver','question one');
    const second=await caller.send('agy:receiver','question two');
    assert.equal(first.delivery,'queued');
    await eventually(()=>caller.inbox().length===2);
    assert.deepEqual(caller.inbox().map(x=>x.reply_to),[first.id,second.id]);
    assert.ok(caller.inbox().every(x=>x.sender==='agy:receiver'&&x.body==='bounded reply'));
    const calls=readFileSync(log,'utf8').trim().split('\n').map(s=>JSON.parse(s));
    assert.equal(calls.length,2);
    const prompt = calls[0].args[calls[0].args.indexOf('-p') + 1];
    assert.match(prompt, /the receiver handles the reply/);
    assert.doesNotMatch(prompt, /请用 Room reply/);
    assert.equal(calls[0].args[calls[0].args.indexOf('--model') + 1], '--human');
    assert.ok(!calls[0].args.includes('--conversation'));
    assert.ok(calls[1].args.includes('12345678-aaaa-4bbb-8ddd-123456789abc'));
    assert.equal(calls[0].session,'agy:receiver');
    const large=await caller.send('agy:receiver','LARGE_RESPONSE');
    await eventually(()=>caller.inbox().some(m=>m.reply_to===large.id));
    const reply=caller.inbox().find(m=>m.reply_to===large.id);
    assert.ok(Buffer.byteLength(reply.body)<100000);
    assert.ok(reply.body.split('\n')[0] === '文'.repeat(Math.floor(80000 / 3)), 'preserve complete preview characters');
    assert.equal(readFileSync(join(home,'agy-results',reply.id+'.txt'),'utf8'),'文'.repeat(40000));
    const ongoing=await caller.send('agy:receiver','WAIT_FOR_STOP');
    const pids=await eventually(()=>{try{return JSON.parse(readFileSync(pidfile,'utf8'));}catch{return null;}});
    await cmd('stop');
    await eventually(()=>{try{process.kill(pid,0);return false;}catch(e){return e.code==='ESRCH';}});
    for(const sub of pids) await eventually(()=>{try{process.kill(sub,0);return false;}catch(e){return e.code==='ESRCH';}});
    assert.match(caller.inbox().find(m=>m.reply_to===ongoing.id).body,/unknown/);
    const parked=await caller.send('agy:receiver','offline request');
    assert.equal(parked.delivery,'parked');
    pid=(await cmd('start','--cwd',home)).pid;
    await sleep(500);
    assert.equal(readFileSync(log,'utf8').trim().split('\n').length,4);
  } finally {
    try { await cmd('stop'); } finally { caller?.close(); }
    if(pid) await eventually(()=>{try{process.kill(pid,0);return false;}catch(e){return e.code==='ESRCH';}});
  }
});
