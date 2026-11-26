import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Room } from '../lib/room.mjs';
import { remoteDm } from '../integrations/lan/index.mjs';
import { startLanServer } from '../integrations/lan/lan-daemon.mjs';
import { createPairOffer, closePairOffer, decidePairRequest, loadPairOffer, findPeer, listPeers, loadOrCreateIdentity,
  saveLanConfig, setPeerTerms, trustPeer, writeDaemonState } from '../integrations/lan/lan-store.mjs';
import { connectSecure, acceptSecure } from '../integrations/lan/lan-wire.mjs';
import { pairWithCode, pairByRequest, remoteWho } from '../integrations/lan/lan-client.mjs';
import { encodePairingCode, fingerprintDigest } from '../integrations/lan/lan-crypto.mjs';

const execute = promisify(execFile);
const runner = fileURLToPath(new URL('../integrations/lan/runner.mjs', import.meta.url));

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
  const sender = a.open('builder:first'), target = b.open('reviewer:second');
  const peer = findPeer('target',a.env);
  assert.deepEqual((await remoteWho(peer,a.identity,a.env)).entries.map(x=>x.address),[target.session]);
  target.catalog.rename('reviewer');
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
});

test('a one-use grant permits exactly one incoming DM',async t=>{
  const a = await machine(t,'origin'), b = await machine(t,'target');
  await pair(a,b,{ttl_ms:60000,uses:1});
  const s=a.open('test:s'), r=b.open('test:r');
  assert.equal((await remoteDm(s,'test:r@target','one',{id:'one'})).stored,true);
  assert.equal((await remoteDm(s,'test:r@target','two',{id:'two'})).stored,false);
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

test('an authenticated link lost after request yields unknown and suppresses replay', async t=>{
  const a=await machine(t,'origin'), home=mkdtempSync(join(tmpdir(),'room-network-drop-'));
  const id=loadOrCreateIdentity({ROOM_HOME:home});
  let submitted=0;
  const server=createServer(async socket=>{
    socket.on('error',()=>{});
    try {
      const conn=await acceptSecure(socket,id,fp=>({paired:fp===a.identity.fingerprint,name:'drop'}));
      await conn.channel.receive(1000);
      submitted++;
      conn.channel.destroy();
    } catch { socket.destroy(); }
  });
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  onCleanup(t,async()=>{await new Promise(ok=>server.close(ok));rmSync(home,{recursive:true,force:true});});
  trustPeer({key:id.publicKey,name:'drop',addr:'127.0.0.1:'+server.address().port},a.env);
  const sender=a.open('writer:one');
  for(let i=0;i<2;i++) {
    const result=await remoteDm(sender,'reader:two@drop','one request',{id:'same-id'});
    assert.equal(result.stored,null);
    assert.equal(result.wake,'unknown');
  }
  assert.equal(submitted,1);
});

test('LAN CLI opts in on an ephemeral loopback port and releases it on down', async t=>{
  const home=mkdtempSync(join(tmpdir(),'room-lan-cli-'));
  const env={...process.env,ROOM_HOME:home,LANG:'en_US.UTF-8'};
  const cli=(...args)=>execute(process.execPath,[runner,...args],{env,timeout:30000});
  let start=false;
  try {
    assert.equal(JSON.parse((await cli('status','--json')).stdout).running,false);
    start=true;
    await cli('up','--bind','127.0.0.1','--port','0','--no-discover');
    const state=JSON.parse((await cli('status','--json')).stdout).daemon;
    assert.equal(state.bind,'127.0.0.1');
    assert.ok(state.port>0);
    await cli('down'); start=false;
    assert.equal(JSON.parse((await cli('status','--json')).stdout).running,false);
    const {createServer}=await import('node:net');
    const probe=createServer();
    await new Promise((ok,fail)=>probe.once('error',fail).listen(state.port,'127.0.0.1',ok));
    await new Promise(ok=>probe.close(ok));
  } finally {
    if(start) await cli('down');
    rmSync(home,{recursive:true,force:true});
  }
});
