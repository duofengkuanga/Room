import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Room } from '../lib/room.mjs';
import { DatabaseSync } from '../lib/sqlite.mjs';
import { remoteDm } from '../integrations/lan/index.mjs';
import { startLanServer } from '../integrations/lan/lan-daemon.mjs';
import { autostartPlan, autostartState, disableAutostart, enableAutostart } from '../integrations/lan/lan-autostart.mjs';
import { createPairOffer, closePairOffer, decidePairRequest, loadPairOffer, findPeer, listPeers, loadLanConfig, loadOrCreateIdentity,
  grantTerms, settlePairRequest, submitPairRequest,
  saveLanConfig, setPeerTerms, trustPeer, writeDaemonState } from '../integrations/lan/lan-store.mjs';
import { connectSecure, acceptSecure, formatHostPort, parseHostPort } from '../integrations/lan/lan-wire.mjs';
import { pairWithCode, pairByRequest, remoteWho, replyTerms } from '../integrations/lan/lan-client.mjs';
import { encodePairingCode, fingerprintDigest } from '../integrations/lan/lan-crypto.mjs';
import { version } from '../lib/maintenance.mjs';

const execute = promisify(execFile);
const runner = fileURLToPath(new URL('../integrations/lan/runner.mjs', import.meta.url));

test('LaunchAgent distinguishes absent, matching and stale configuration from file failures', t => {
  const home = mkdtempSync(join(tmpdir(), 'room-lan-autostart-'));
  const command = ['/opt/room bin/room', 'lan'];
  const plan = autostartPlan('darwin', command, {}, home);
  t.after(() => rmSync(home, {recursive:true, force:true}));
  assert.equal(autostartState(plan), 'off');
  assert.equal(disableAutostart(plan), false);
  fs.mkdirSync(plan.path, {recursive:true});
  assert.throws(() => autostartState(plan));
  assert.throws(() => disableAutostart(plan));
  fs.rmdirSync(plan.path);

  assert.equal(enableAutostart(plan), plan.path);
  assert.equal(autostartState(plan), 'on');
  // Different shell PATH alone does not mark LaunchAgent stale
  const otherPathPlan = autostartPlan('darwin', command, { PATH: '/custom/bin:/usr/bin' }, home);
  assert.equal(autostartState(otherPathPlan), 'on');
  fs.writeFileSync(plan.path, plan.content + ' ');
  assert.equal(autostartState(plan), 'stale');
  assert.equal(disableAutostart(plan), true);
  assert.throws(() => autostartPlan('linux', command, {}, home), /Apple Silicon Mac/);
});

test('concurrent first use creates one durable LAN identity', async t => {
  const home = mkdtempSync(join(tmpdir(), 'room-lan-identity-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const calls = Array.from({length: 6}, () => execute(process.execPath, [runner, 'status', '--json'], {
    env: {...process.env, ROOM_HOME:home},
  }));
  const statuses = await Promise.all(calls);
  const expected = loadOrCreateIdentity({ROOM_HOME:home}).fingerprint;
  assert.ok(statuses.every(status => JSON.parse(status.stdout).fingerprint === expected));
});

test('identity publication preserves a competing legacy exclusive create', t => {
  const home = mkdtempSync(join(tmpdir(), 'room-lan-legacy-identity-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const legacyHome = join(home, 'legacy');
  const legacy = loadOrCreateIdentity({ROOM_HOME:legacyHome});
  const publish = fs.linkSync;
  const competing = t.mock.method(fs, 'linkSync', (staged, destination) => {
    fs.copyFileSync(join(legacyHome, 'lan', 'identity.json'), destination, fs.constants.COPYFILE_EXCL);
    publish(staged, destination);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(loadOrCreateIdentity({ROOM_HOME:home}).fingerprint, legacy.fingerprint);
    assert.equal(competing.mock.callCount(), 1);
    assert.deepEqual(fs.readdirSync(join(home, 'lan')), ['identity.json']);
  } finally {
    competing.mock.restore();
    syncBuiltinESMExports();
  }
});

test('pairing retains finite and exhausted grants and rejects invalid limits', () => {
  assert.deepEqual(grantTerms({ttl_ms:null, uses:1}), {uses_left:1});
  assert.throws(() => grantTerms({ttl_ms:null}), /Invalid LAN peer grant/);
  const expired = '2000-01-01T00:00:00.000Z';
  assert.deepEqual(replyTerms({expires_at: expired, uses: 0}), {expires_at: expired, uses_left: 0});
  assert.deepEqual(replyTerms({}), {});
  assert.throws(() => replyTerms({expires_at: 'invalid'}), /expiry/);
  assert.throws(() => replyTerms({uses: -1}), /use limit/);
});

test('an approval must settle before its offer expires', t => {
  const home = mkdtempSync(join(tmpdir(), 'room-offer-expiry-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const env = {ROOM_HOME:home};
  const start = Date.now();
  const clock = t.mock.method(Date, 'now', () => start);
  const {offer} = createPairOffer({mode:'approve', ttlMs:1000}, env);
  const {requestId} = submitPairRequest({}, env);
  assert.equal(decidePairRequest(offer.id, requestId, true, env), true);
  clock.mock.mockImplementation(() => start + 1000);
  assert.deepEqual(settlePairRequest(offer.id, requestId, assert.fail, false, env), {state:'timeout'});
});

test('LAN return addresses round trip for IPv4 and IPv6', () => {
  for (const host of ['127.0.0.1', '::1', 'fe80::12%en0']) {
    assert.deepEqual(parseHostPort(formatHostPort(host, 10000)), {host, port:10000});
  }
  assert.deepEqual(parseHostPort('::1:10000'), {host:'::1', port:10000});
  assert.equal(parseHostPort('[broken]:10000'), null);
});

const resources = new WeakMap();
function onCleanup(t, close) {
  let list = resources.get(t);
  if (!list) {
    list = [];
    resources.set(t, list);
    // A failing t.after hook skips later hooks. Always stop every fixture listener.
    t.after(async () => {
      const results = await Promise.allSettled(list.map(fn => Promise.resolve().then(fn)));
      const failures = results.filter(r => r.status === 'rejected').map(r => r.reason);
      if (failures.length) throw new AggregateError(failures, 'LAN fixture cleanup failed', { cause: failures[0] });
    });
  }
  list.push(close);
}

async function machine(t, name) {
  const home = mkdtempSync(join(tmpdir(), 'room-network-test-'));
  const env = { ROOM_HOME: home };
  const identity = loadOrCreateIdentity(env);
  const config = { bind: '127.0.0.1', port: 0, discover: false, name };
  saveLanConfig(config, env);
  const server = await startLanServer({ identity, config, lang: 'en', env });
  writeDaemonState({ pid: process.pid, port: server.port, started_at: new Date().toISOString() }, env);
  const sessions = [];
  onCleanup(t, async () => {
    try { await server.close(); }
    finally {
      for (const session of sessions) session.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
  function open(address) {
    const session = new Room(address,home);
    sessions.push(session);
    return session;
  }
  return { env, identity, home, port: server.port, open };
}

async function pair(a, b, grant) {
  const { offer, token } = createPairOffer({ mode: 'code', grant }, b.env);
  const invite = encodePairingCode(fingerprintDigest(b.identity.publicKey), token);
  await pairWithCode(invite, a.identity, { addr: '127.0.0.1:' + b.port, label: 'target' }, a.env);
  closePairOffer(offer.id, b.env);
}

test('unpaired machines cannot list Room sessions and a mismatching pinned identity refuses the handshake', async t => {
  const a = await machine(t, 'origin'), b = await machine(t, 'target');
  const dest = {host: '127.0.0.1', port: b.port};
  await assert.rejects(connectSecure(dest, a.identity, {kind:'fingerprint', fingerprint:a.identity.fingerprint},{listenPort:null}),
    e => e.code === 'peer-key-mismatch');
  const conn = await connectSecure(dest, a.identity, {kind:'fingerprint', fingerprint:b.identity.fingerprint},{listenPort:null});
  try {
    assert.equal(conn.paired, false);
    conn.channel.send({op:'who'});
    assert.deepEqual(await conn.channel.receive(1000), {ok:false,error:'unpaired'});
  } finally { conn.channel.destroy(); }
  assert.equal(listPeers(a.env).length + listPeers(b.env).length, 0);
});

test('a paired Room exchanges registered rosters, quiet DMs, and correctly correlated replies', async t => {
  const a = await machine(t, 'origin'), b = await machine(t, 'target');
  await pair(a,b);
  const sender = a.open('builder:first'), target = b.open('pi:deadbeef-aaaa-4bbb-8ddd-123456789abc');
  const peer = findPeer('target',a.env);
  assert.deepEqual((await remoteWho(peer,a.identity,a.env)).entries.map(x=>x.address),[target.session]);
  target.catalog.rename('reviewer');
  const wrongCase = await remoteDm(sender, target.session.toUpperCase() + '@target', 'wrong UUID spelling');
  assert.equal(wrongCase.stored,false);
  const sent = await remoteDm(sender,'reviewer@target','patch ready',{id:'network-job'});
  assert.equal(sent.stored,true);
  const got = target.inbox();
  assert.equal(got.length,1);
  assert.equal(got[0].body,'patch ready');
  assert.equal(sent.channel,got[0].channel);
  assert.equal(sent.seq,got[0].seq);
  assert.notEqual(sent.local_channel,sent.channel);
  assert.equal(got[0].sender,'lan:'+sender.session+'@'+a.identity.fingerprint);
  const answer=await target.reply(sent.id,'reviewed','network-answer');
  assert.equal(answer.delivery,'submitted');
  assert.equal(sender.inbox()[0].reply_to,sent.id);
  const quiet = await remoteDm(sender,target.session+'@target','FYI',{id:'quiet-job',noWake:true});
  assert.equal(quiet.wake,'skipped');
  assert.equal(target.read(quiet.id).delivery,'skipped');
  const retry=await remoteDm(sender,target.session+'@target','FYI',{id:'quiet-job',noWake:true});
  assert.equal(retry.id,quiet.id);
  assert.equal(target.inbox().length,2);
  const refused=await remoteDm(sender,'unknown:absent@target','nowhere',{id:'bad-target'});
  assert.equal(refused.stored,false);
  assert.ok(!target.peers().includes('unknown:absent'));
  await assert.rejects(remoteDm(sender,'claude-code:one@target','x'),/excludes Claude Code/);
  setPeerTerms(peer.fingerprint,{expires_at:new Date(0).toISOString()},a.env);
  await assert.rejects(remoteDm(sender,target.session+'@target','x'),/active paired peer/);
  const who = (...args) => execute(process.execPath, [runner, 'who', ...args], {env:{...process.env, ROOM_HOME:a.home, ROOM_LANG:'en'}});
  assert.deepEqual(JSON.parse((await who('--json')).stdout).peers, [
    {peer:'target', expires_at:new Date(0).toISOString(), error:'trust-expired'},
  ]);
  assert.match((await who()).stdout, /trust expired/);
});

test('a remote roster truncated before a duplicate alias cannot authorize alias routing', async t => {
  const a = await machine(t, 'origin'), b = await machine(t, 'target');
  await pair(a,b);
  const sender = a.open('sender:test'), first = b.open('a:first');
  first.catalog.rename('z-last');
  const old = await remoteDm(sender, 'z-last@target', 'existing', {id:'existing'});
  const db = new DatabaseSync(join(b.home, 'room.sqlite'));
  try {
    db.exec('BEGIN');
    const peer = db.prepare('INSERT INTO peers VALUES (?)');
    const enroll = db.prepare('INSERT INTO room_enrolled_sessions VALUES (?)');
    for (let i = 0; i < 199; i++) {
      peer.run('middle:' + i);
      enroll.run('middle:' + i);
    }
    db.exec('COMMIT');
  } finally { db.close(); }
  const last = b.open('z:last');
  const who = (...args) => execute(process.execPath, [runner, 'who', ...args], {
    env: {...process.env, ROOM_HOME:a.home, ROOM_LANG:'en'},
  });
  const [roster] = JSON.parse((await who('--json')).stdout).peers;
  assert.equal(roster.entries.length, 200);
  assert.equal(roster.truncated, true);
  assert.equal(roster.entries[0].label, 'z-last');
  assert.ok(!roster.entries.some(e => e.address === 'z:last@target'));
  assert.match((await who()).stdout, /partial roster/i);
  await assert.rejects(remoteDm(sender, 'z-last@target', 'new'), /complete host:session/);
  assert.equal((await remoteDm(sender, 'z-last@target', 'existing', {id:old.id})).code, 409);
  assert.equal((await remoteDm(sender, 'z:last@target', 'full address')).stored, true);
  assert.deepEqual(last.inbox().map(m => m.body), ['full address']);
  assert.equal(first.inbox().length, 1);
});

test('a one-use grant permits exactly one incoming DM',async t=>{
  const a = await machine(t,'origin'), b = await machine(t,'target');
  await pair(a,b,{ttl_ms:60000,uses:1});
  const s=a.open('test:s'), r=b.open('test:r');
  const sends = await Promise.all(['one','two'].map(id => remoteDm(s,'test:r@target',id,{id})));
  assert.deepEqual(sends.map(result => result.stored).sort(), [false,true]);
  assert.equal(r.inbox().length,1);
});

test('SAS pairing requires the inviter decision and records both machines only after approval', async t=>{
  const a = await machine(t,'origin'), b = await machine(t,'target');
  const {offer}=createPairOffer({mode:'approve'},b.env);
  let shown;
  const pending=pairByRequest(b.identity.fingerprint.slice(0,20),a.identity,{
    addrs:['127.0.0.1:'+b.port], onSas:s=>{shown=s;}
  },a.env);
  try {
    let request;
    const until=Date.now()+3000;
    while(!request && Date.now()<until) {
      await delay(20); request=loadPairOffer(offer.id,b.env)?.request;
    }
    assert.ok(request && shown);
    assert.ok(request.sas===shown);
    assert.equal(listPeers(a.env).length + listPeers(b.env).length,0);
    assert.equal(decidePairRequest(offer.id,request.id,true,b.env),true);
    const {peer}=await pending;
    assert.equal(peer.fingerprint,b.identity.fingerprint);
    assert.equal(listPeers(b.env)[0].fingerprint,a.identity.fingerprint);
  } finally { closePairOffer(offer.id,b.env); await pending.catch(()=>{}); }
});

test('lost or contradictory receipts preserve uncertainty and suppress replay', async t=>{
  const a=await machine(t,'origin'), home=mkdtempSync(join(tmpdir(),'room-network-drop-'));
  const id=loadOrCreateIdentity({ROOM_HOME:home});
  let submitted=0;
  const server=createServer(async socket=>{
    socket.on('error',()=>{});
    try {
      const conn=await acceptSecure(socket,id,fp=>({paired:fp===a.identity.fingerprint,name:'drop'}));
      const request = await conn.channel.receive(1000);
      submitted++;
      if (request.id === 'lost') conn.channel.destroy();
      else {
        conn.channel.send({ok:true, id:request.id, delivery:'queued', channel:'dm-'+'a'.repeat(40),
          seq:1, stored:request.id === 'not-stored' ? false : null});
        conn.channel.close();
      }
    } catch { socket.destroy(); }
  });
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  onCleanup(t,async()=>{await new Promise(ok=>server.close(ok));rmSync(home,{recursive:true,force:true});});
  trustPeer({key:id.publicKey,name:'drop',addr:'127.0.0.1:'+server.address().port},a.env);
  const sender=a.open('writer:one');
  for (const id of ['lost', 'not-stored', 'uncertain']) {
    for(let i=0;i<2;i++) {
      const result=await remoteDm(sender,'reader:two@drop','one request',{id});
      assert.equal(result.stored,null);
      assert.equal(result.wake,'unknown');
    }
  }
  assert.equal(submitted,3);
});

test('LAN CLI opts in on an ephemeral loopback port and releases it on down', async t=>{
  const home=mkdtempSync(join(tmpdir(),'room-lan-cli-'));
  const env={...process.env,ROOM_HOME:home,ROOM_LANG:'en'};
  const cli=(...args)=>execute(process.execPath,[runner,...args],{env,timeout:30000});
  let start=false;
  try {
    await assert.rejects(cli('status','extra'), /usage:/);
    await assert.rejects(cli('up','--discover','--no-discover'), /usage:/);
    assert.equal(JSON.parse((await cli('status','--json')).stdout).running,false);
    const legacy = {pid:process.pid, port:12345, started_at:new Date().toISOString()};
    writeDaemonState(legacy, env);
    assert.equal(JSON.parse((await cli('status','--json')).stdout).daemon.pid, process.pid);
    writeDaemonState({...legacy, process_identity:'0'}, env);
    assert.equal(JSON.parse((await cli('status','--json')).stdout).running,false);
    const beforeProcess = new Date('2000-01-01T00:00:00Z');
    writeDaemonState({...legacy, started_at:beforeProcess.toISOString()}, env);
    const oldLock = join(home, 'lan', 'daemon.lock');
    fs.writeFileSync(oldLock, String(process.pid), {mode:0o600});
    fs.utimesSync(oldLock, beforeProcess, beforeProcess);
    assert.equal(JSON.parse((await cli('status','--json')).stdout).running,false);
    start=true;
    const up = JSON.parse((await cli('up','--bind','127.0.0.1','--port','0','--no-discover','--json')).stdout);
    const state=JSON.parse((await cli('status','--json')).stdout).daemon;
    assert.equal(up.pid, state.pid);
    assert.notEqual(state.pid, process.pid);
    assert.equal(typeof state.process_identity, 'string');
    assert.equal(state.bind,'127.0.0.1');
    assert.equal(loadLanConfig(env).port,0);
    assert.equal(state.version,version);
    assert.ok(state.port>0);
    const pair = spawn(process.execPath, [runner, 'pair', '--json'], {env, stdio:['ignore','pipe','pipe']});
    const exited = new Promise(resolve => pair.once('close', resolve));
    let stdout = '', progress = '';
    pair.stdout.setEncoding('utf8').on('data', text => { stdout += text; });
    pair.stderr.setEncoding('utf8').on('data', text => { progress += text; });
    try {
      const deadline = Date.now() + 5000;
      while (!progress.includes('waiting for a pairing request') && pair.exitCode === null && Date.now() < deadline) await delay(25);
      assert.ok(progress.includes('room lan join') && progress.includes('waiting for a pairing request'));
      assert.equal(stdout, '');
      pair.kill('SIGTERM');
      assert.equal(await exited, 130);
      assert.deepEqual(JSON.parse(stdout), {paired:false, cancelled:true});
    } finally { if (pair.exitCode === null && !pair.signalCode) pair.kill('SIGKILL'); await exited; }
    const down = JSON.parse((await cli('down', '--json')).stdout); start=false;
    assert.deepEqual(down, {running:false, stopped:true, pid:state.pid});
    assert.equal(JSON.parse((await cli('status','--json')).stdout).running,false);
    const probe=createServer();
    await new Promise((ok,fail)=>probe.once('error',fail).listen(state.port,'127.0.0.1',ok));
    await new Promise(ok=>probe.close(ok));
  } finally {
    if(start) await cli('down');
    rmSync(home,{recursive:true,force:true});
  }
});
