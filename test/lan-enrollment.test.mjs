import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from '../lib/sqlite.mjs';
import { Room } from '../lib/room.mjs';
import { handleLanDm, lanWhoEntries } from '../integrations/lan/bridge.mjs';
import { remoteDm } from '../integrations/lan/index.mjs';
import { loadOrCreateIdentity, setPeerTerms, trustPeer } from '../integrations/lan/lan-store.mjs';

test('paired LAN access requires local enrollment, independently of old peers and automatic discovery', async t => {
  const home = mkdtempSync(join(tmpdir(), 'room-lan-enrollment-'));
  const env = { ROOM_HOME: home };
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, 'room.sqlite');
  const old = new DatabaseSync(path);
  old.exec('CREATE TABLE peers(address TEXT PRIMARY KEY NOT NULL)');
  const observed = 'codex:12345678-aaaa-4bbb-8ddd-123456789abc';
  old.prepare('INSERT INTO peers(address) VALUES(?)').run(observed);
  old.close();
  // Existing databases are private, including the pre-migration fixture.
  if (process.platform !== 'win32') chmodSync(path, 0o600);
  const local = new Room('fixture:joined', home);
  const db = new DatabaseSync(path);
  const grok = 'grok:22345678-aaaa-4bbb-8ddd-123456789abc';
  try {
    db.prepare('INSERT INTO peers(address) VALUES(?)').run(grok);
    db.prepare("INSERT INTO room_activity(address,status,observed_at,pid) VALUES(?,'available',?,?)")
      .run(grok, Date.now(), process.pid);
    assert.ok(local.catalog.list().some(entry => entry.address === grok));
    assert.deepEqual((await lanWhoEntries(env)).map(e => e.address), [local.session]);
    let uses = 0;
    const peer = { fingerprint: 'a'.repeat(52) };
    const request = { op:'dm-quiet', from:'sample:sender', id:'lan-probe', body:'local fixture' };
    const consume = () => { uses++; return true; };
    for (const to of [observed, grok]) {
      assert.deepEqual(await handleLanDm({ ...request, to }, peer, 'en', env, consume), {ok:false, error:'not-found'});
    }
    for (const from of ['claude-code:sender', 'lan:sample:surrogate@' + 'b'.repeat(52)]) {
      assert.deepEqual(await handleLanDm({ ...request, from, to:local.session }, peer, 'en', env, consume), {ok:false,error:'bad-address'});
    }
    assert.deepEqual(await handleLanDm({ ...request, reply_to:'absent', to:local.session }, peer,'en',env,consume),
      {ok:false,error:'bad-reply-route'});
    assert.equal(uses, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM messages').get().n, 0);
    assert.ok((await handleLanDm({ ...request, to:local.session }, peer, 'en', env, consume)).ok);
    assert.equal(uses, 1);
    assert.equal(local.inbox()[0].sender, 'lan:sample:sender@' + peer.fingerprint);
    assert.deepEqual(local.enrolledSessions(), [local.session]);
    assert.deepEqual((await lanWhoEntries(env)).map(e => e.address), [local.session]);
    const send = Room.prototype.send;
    t.mock.method(Room.prototype,'send',async function(...args) {
      await send.apply(this,args);
      throw new Error('Fixture failed between commit and acknowledgement.');
    });
    const saved = await handleLanDm({ ...request,id:'ack-failure',to:local.session }, peer,'en',env,consume);
    assert.equal(saved.delivery,'skipped');
    assert.equal(saved.seq,2);
    assert.ok(saved.channel.startsWith('dm-'));
  } finally { db.close(); local.close(); }
});

test('revoked or expired trust cannot erase a prior LAN commit, or retarget its id', async t => {
  const home = mkdtempSync(join(tmpdir(),'room-lan-cached-receipt-'));
  const other = mkdtempSync(join(tmpdir(),'room-lan-local-fixture-'));
  t.after(() => { rmSync(home,{recursive:true,force:true}); rmSync(other,{recursive:true,force:true}); });
  const env = { ROOM_HOME:home };
  const identity = loadOrCreateIdentity({ ROOM_HOME:other });
  const fingerprint = identity.fingerprint;
  const to = 'reviewer:one';
  const canonical = 'lan:' + to + '@' + fingerprint;
  new Room(canonical,home).close();
  const sender = new Room('fixture:sender',home);
  const db = new DatabaseSync(join(home,'room.sqlite'));
  try {
    // No transport can start: the peer has never been paired. Seed the two possible durable receipts.
    const sent = await sender.send(canonical,'immutable body','existing-id',{noWake:true});
    assert.equal(sent.delivery,'unavailable');
    const remoteChannel = 'dm-' + 'f'.repeat(40);
    const confirmed = {channel:remoteChannel,seq:3,delivery:'skipped'};
    db.prepare("UPDATE messages SET delivery='skipped',detail=? WHERE id=?")
      .run('Remote commit confirmed: ' + JSON.stringify(confirmed),sent.id);
    const opts={id:sent.id,noWake:true};
    const cached = await remoteDm(sender,to+'@'+fingerprint,'immutable body',opts);
    assert.equal(cached.stored,true);
    assert.equal(cached.channel,remoteChannel);
    assert.equal(cached.seq,3);
    const peer = trustPeer({ key:identity.publicKey, label:'cached-peer', name:'cached-peer', addr:'127.0.0.1:1' },env);
    const roster = dest => async () => ({entries:[{ label:'review', address:dest }]});
    assert.equal((await remoteDm(sender,'review@cached-peer','immutable body',opts,roster(to))).seq,3);
    const renamed=await remoteDm(sender,'review@cached-peer','immutable body',opts,roster('reviewer:two'));
    assert.equal(renamed.code,409);
    assert.equal(renamed.existing.stored,true);
    setPeerTerms(peer.fingerprint,{uses_left:0},env);
    assert.equal((await remoteDm(sender,to+'@cached-peer','immutable body',opts)).stored,true);
    for(const [key,body,args] of [
      ['review@cached-peer','immutable body',opts],
      ['different:target@cached-peer','immutable body',opts],
      [to+'@cached-peer','changed body',opts],
      [to+'@cached-peer','immutable body',{id:sent.id,noWake:false}],
      [to+'@unknown-peer','immutable body',opts],
      [to+'@cached-peer','immutable body',{...opts,batchItems:2}],
    ]) {
      const conflict=await remoteDm(sender,key,body,args);
      assert.equal(conflict.code,409);
      assert.equal(conflict.stored,null);
      assert.equal(conflict.existing.stored,true);
    }
    db.prepare("UPDATE messages SET delivery='unknown',detail='no receipt' WHERE id=?").run(sent.id);
    const uncertain=await remoteDm(sender,to+'@cached-peer','immutable body',opts);
    assert.equal(uncertain.stored,null);
    assert.equal(uncertain.wake,'unknown');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM messages').get().n,1);
  } finally { db.close(); sender.close(); }
});
