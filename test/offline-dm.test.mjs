import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Room } from '../lib/room.mjs';

function workspace(t) {
  const home = mkdtempSync(join(tmpdir(),'room-offline-dm-'));
  const sessions = [];
  t.after(() => {
    for (const session of sessions) session.close();
    rmSync(home,{recursive:true,force:true});
  });
  const open = address => {
    const room=new Room(address,home);
    sessions.push(room);
    return room;
  };
  return {open, sender:open('sample:sender')};
}

test('complete offline address parks once, stays outside the roster, and only the real owner claims history',async t=>{
  const {open,sender}=workspace(t);
  const newcomer='my-editor:session-574';
  await assert.rejects(sender.send(newcomer,'strict'),/Unknown recipient/);
  const first=await sender.parkDm(newcomer,'await pickup','park-once');
  assert.equal(first.delivery,'parked');
  const retry=await sender.parkDm(newcomer,'await pickup','park-once');
  assert.equal(retry.seq,first.seq);
  assert.deepEqual(sender.peers(),[sender.session]);
  assert.deepEqual(sender.enrolledSessions(),[sender.session]);
  assert.equal(sender.catalog.resolve('my-editor-session-574'),null);
  await assert.rejects(sender.send(newcomer,'still strict'),/Unknown recipient/);
  const group=await sender.channels.send('dev','@my-editor:session-574 news');
  assert.deepEqual(group.unmatched,[newcomer]);assert.deepEqual(group.deliveries,[]);
  await assert.rejects(sender.channels.send('dev','explicit mention',{extraTargets:[newcomer]}),/Unknown recipient/);
  const stranger=open('another:session');
  assert.throws(()=>stranger.read(first.id),/not found/);
  assert.throws(()=>stranger.channels.read(first.channel),/Private/);
  const owner=open(newcomer);
  assert.ok(sender.peers().includes(newcomer));assert.ok(sender.enrolledSessions().includes(newcomer));
  assert.equal(owner.take(),null);
  assert.deepEqual(owner.inbox().map(m=>[m.id,m.delivery]),[['park-once','parked']]);
  assert.equal(owner.channels.inbox().find(m=>m.channel===first.channel)?.unread,1);
  assert.equal(owner.channels.read(first.channel)[0].body,'await pickup');
  const reply=await owner.reply(first.id,'received');
  assert.equal(reply.recipient,sender.session);assert.equal(reply.reply_to,first.id);
  const next=await sender.parkDm(newcomer,'new request');
  assert.equal(next.delivery,'stored');assert.equal(owner.take().id,next.id);
  assert.equal((await sender.send(newcomer,'await pickup','park-once')).delivery,'parked');
});

test('reservations never grant transport or paired LAN eligibility through discovery, aliases, or another relay', async t=>{
  const {open,sender}=workspace(t);
  const target='codex:0216a618-aaaa-4bad-8dbb-bbbbbbbbeeee';
  const parked=await sender.parkDm(target,'no native call','offline-codex');
  assert.equal(parked.delivery,'parked');
  sender.catalog.db.prepare('INSERT INTO room_activity VALUES(?,?,?,?,?)').run(target,'available',Date.now(),null,process.pid);
  assert.equal(sender.catalog.list().some(row=>row.address===target),false);
  assert.equal(sender.catalog.resolve('codex-0216a618'),null);
  assert.equal(sender.enrolledSessions().includes(target),false);
  const remote=open('lan:sample:partner@'+'a'.repeat(52));
  await assert.rejects(sender.catalog.subscribe(remote.session), /Remote idle subscriptions/);
  assert.throws(()=>remote.parkDm('sample:another','no proxy'),/only available for local/);
  assert.throws(()=>sender.parkDm(remote.session,'invalid route'),/only available for local/);
  for(const invalid of ['reviewer','codex-12345678','claude-code:session','codex:12345678','grok:abcd']) {
    assert.throws(()=>sender.parkDm(invalid,'no'));
  }
  for(const invalid of ['pi:abcd1234','antigravity:abcd1234','opencode:oc-abcd1234','surface:1','tool:name@remote']) {
    await assert.rejects(sender.parkDm(invalid,'no'),/complete local native/);
  }
  assert.equal(sender.catalog.db.prepare('select count(*) n from room_offline_reservations').get().n,1);
});

test('the agy receiver alias observes the same ambiguity rules as other short addresses', t => {
  const {open, sender} = workspace(t);
  sender.catalog.rename('agy');
  open('agy:receiver');
  assert.throws(() => sender.catalog.resolve('agy'), /Ambiguous/);
  assert.throws(() => sender.catalog.rename('AGY', {force:true}), /collides/);
  sender.catalog.rename(null, {clear:true});
  assert.equal(sender.catalog.resolve('agy'), 'agy:receiver');
});

test('conflicting message IDs and invalid payloads never reserve an additional address', async t=>{
  const {sender}=workspace(t);
  const first=await sender.parkDm('tool:first','a','conflict');
  await assert.rejects(sender.parkDm('tool:different','a',first.id),/already in use/);
  await assert.rejects(sender.parkDm('tool:empty',''),/text is required/);
  assert.equal(sender.catalog.db.prepare('select count(*) n from room_offline_reservations').get().n,1);
});

test('UUID casing preserves parked messages and existing mixed-case mailboxes', async t => {
  const {open, sender} = workspace(t);
  const uuid = 'abcd1234-aaaa-4bbb-8ccc-abcdef123456';
  const first = await sender.parkDm('pi:' + uuid.toUpperCase(), 'before enrollment');
  const owner = open('pi:' + uuid.toUpperCase());
  assert.equal(owner.session, 'pi:' + uuid);
  assert.equal(owner.inbox()[0].id, first.id);
  const spelling = 'pi:' + uuid.toUpperCase();
  assert.equal((await sender.channels.direct(spelling, 'direct')).recipient, owner.session);
  const post = await sender.channels.send('dev', '@reviewer look', {resolve: () => spelling});
  assert.deepEqual(post.deliveries.map(m => m.recipient), [owner.session]);

  const legacy = 'antigravity:' + uuid.toUpperCase();
  sender.catalog.db.prepare('INSERT INTO peers(address) VALUES (?)').run(legacy);
  const msg = await sender.send('antigravity:' + uuid, 'existing mailbox');
  assert.equal(msg.recipient, legacy);
  const prevAgyConv = process.env.ANTIGRAVITY_CONVERSATION_ID;
  try {
    process.env.ANTIGRAVITY_CONVERSATION_ID = uuid;
    assert.equal(open('antigravity:' + uuid).inbox()[0].id, msg.id);
    process.env.ANTIGRAVITY_CONVERSATION_ID = '';
    assert.throws(() => open('antigravity:' + uuid), /Register an Antigravity address from its own conversation/);
  } finally {
    if (prevAgyConv === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    else process.env.ANTIGRAVITY_CONVERSATION_ID = prevAgyConv;
  }
  sender.catalog.db.prepare('INSERT INTO peers(address) VALUES (?)').run('antigravity:' + uuid);
  assert.throws(() => sender.catalog.resolve('antigravity:Ab' + uuid.slice(2)), /Ambiguous/);
  assert.equal(sender.catalog.resolve(legacy), legacy);
});
