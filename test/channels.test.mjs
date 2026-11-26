import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Room } from '../lib/room.mjs';
import { dmChannel, batchBody } from '../lib/channels.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'room-channel-'));
  const sessions = ['tool:a', 'tool:b', 'sample:external native id', 'test:outsider'].map(s => new Room(s, dir));
  t.after(() => { sessions.forEach(room => room.close()); rmSync(dir, {recursive: true, force: true}); });
  return { dir, a: sessions[0], b: sessions[1], c: sessions[2], outsider: sessions[3] };
}

test('channel fanout uses one post, deduplicates registered mentions and replies to the original author', async t => {
  const {a,b,c,outsider} = fixture(t);
  b.catalog.rename('reviewer');
  const body = 'review @reviewer and @{sample:external native id} and @tool:b. x@invalid.example';
  const post = await a.channels.send('dev', body, {id:'request'});
  assert.equal(post.seq, 1);
  assert.deepEqual(post.deliveries.map(x => x.recipient), [b.session, c.session]);
  const repeat = await a.channels.send('dev',body,{id:'request'});
  assert.deepEqual(repeat.deliveries.map(m=>m.id),post.deliveries.map(m=>m.id));
  const notification = b.take();
  assert.equal(notification.channel,'dev');
  assert.deepEqual([b.channels.inbox()[0].unread,c.channels.inbox()[0].unread],[1,1]);
  assert.deepEqual(outsider.channels.inbox(),[]);
  const reply = await b.reply(notification.id,'findings','result');
  assert.equal(reply.recipient,a.session);
  assert.equal(reply.channel,'dev');
  assert.equal(reply.reply_to,notification.id);
  assert.equal(reply.reply_to_seq,1);
  assert.equal(a.take().body,'findings');
  assert.equal(c.take().body,body);
  assert.equal(c.take(),null);
  assert.equal(b.take(),null);
  assert.equal(a.channels.stats('dev').messages,2);
});

test('silent records, explicit targets, batch and per-recipient outbox idempotency', async t => {
  const {a,b,c,dir}=fixture(t);
  writeFileSync(join(dir,'batch'),JSON.stringify(['review one','build two']));
  const {body,items} = batchBody(join(dir,'batch'));
  const options = {id:'silent',noWake:true,extraTargets:[b.session],batchItems:items};
  const saved=await a.channels.send('work',body,options);
  assert.equal(saved.wake,'skipped');
  assert.equal(b.take(),null);
  assert.equal(b.inbox()[0].delivery,'skipped');
  assert.equal(b.channels.read('work')[0].body,body);
  assert.equal(a.channels.stats('work').batchItems,2);
  await assert.rejects(a.channels.send('work',body,{...options,extraTargets:[c.session]}),/already in use/);
  const unresolved=await a.channels.send('work','@nobody please look');
  assert.deepEqual(unresolved.unmatched,['nobody']);
  assert.equal(unresolved.wake,'failed');
  assert.equal(a.channels.read('work',{since:0}).length,2);
  await assert.rejects(a.channels.send('work','bad fallback @claude-code:blocked'),/excludes Claude Code/);
  assert.equal(a.channels.read('work',{since:0}).length,2);
  writeFileSync(join(dir,'batch'),'["valid", " "]');
  assert.throws(()=>batchBody(join(dir,'batch')),/non-empty/);
});

test('DM historical logs, cursors and quiet replies are confined to the same participants', async t => {
  const {a,b,outsider}=fixture(t);
  const first=await a.send(b.session,'message one','one',{noWake:true});
  const second=await a.send(b.session,'message two','two',{noWake:true});
  const name=dmChannel(b.session,a.session);
  assert.equal(name,first.channel);
  assert.equal(second.seq,2);
  assert.equal(b.channels.inbox()[0].unread,2);
  assert.throws(()=>outsider.channels.read(name),/Private/);
  assert.throws(()=>outsider.channels.stats(name),/Private/);
  assert.throws(()=>outsider.channels.send(name,'intrusion'),/Private/);
  await assert.rejects(b.channels.send(name,'@test:outsider leak'),/private channel/);
  await b.channels.send(name,'later',{replyTo:2,noWake:true});
  assert.equal(b.channels.inbox()[0].unread,2);
  await b.reply(first.id,'earlier','answer',{noWake:true});
  assert.equal(b.channels.inbox()[0].unread,1);
  assert.deepEqual(b.channels.read(name,{peek:true}).map(m=>m.seq),[2,3,4]);
  assert.equal(b.channels.read(name).length,3);
  assert.deepEqual(b.channels.inbox(),[]);
  assert.equal(b.channels.read(name,{since:0}).length,4);
  assert.equal(a.take(),null);
  assert.equal((await a.send(a.session,'self')).delivery,'skipped');
});

test('watch starts at the tail, supports cancellation and does not advance a read cursor', async t => {
  const {a,b}=fixture(t);
  await a.channels.send('dev','before');
  const abort=new AbortController();
  const watcher=b.channels.watch('dev',{intervalMs:50,signal:abort.signal});
  const pending=watcher.next();
  const after=await a.channels.send('dev','after');
  assert.equal((await pending).value.id,after.id);
  abort.abort();
  assert.equal((await watcher.next()).done,true);
  assert.equal(b.channels.read('dev').length,2);
});

test('legacy messages gain symmetric private channels with intact reply pointers', t => {
  const {dir,a,b,outsider}=fixture(t);
  const db=new DatabaseSync(join(dir,'room.sqlite'));
  try {
    db.prepare('INSERT INTO messages(id,sender,recipient,body) VALUES(?,?,?,?)').run('old-a',a.session,b.session,'old');
    db.prepare('INSERT INTO messages(id,sender,recipient,body,reply_to) VALUES(?,?,?,?,?)').run('old-b',b.session,a.session,'answer','old-a');
  } finally { db.close(); }
  const later=new Room(outsider.session,dir);
  try { assert.deepEqual(later.channels.inbox(),[]); } finally { later.close(); }
  const history=a.channels.read(dmChannel(a.session,b.session));
  assert.deepEqual(history.map(m=>[m.seq,m.id,m.reply_to]),[[1,'old-a',undefined],[2,'old-b',1]]);
});

test('fanout survives a committed claim with unknown outcome and a process restart', async t => {
  const {dir,a,b,c}=fixture(t);
  await a.channels.send('jobs','@tool:b @{sample:external native id} review',{id:'durable'});
  const claimed=b.take();
  assert.equal(claimed.delivery,'unknown');
  const restarted=new Room(a.session,dir);
  try {
    const retry=await restarted.channels.send('jobs','@tool:b @{sample:external native id} review',{id:'durable'});
    assert.equal(retry.seq,1);
    assert.equal(retry.wake,'unknown');
    assert.equal(retry.deliveries.length,2);
    assert.equal(b.take(),null);
    const waiting=c.take();
    assert.equal(waiting.body,claimed.body);
    assert.notEqual(waiting.id,claimed.id);
    assert.equal(c.take(),null);
    const stats=restarted.channels.stats('jobs');
    assert.equal(stats.messages,1);
    assert.equal(stats.deliveryOutcomes.unknown,2);
    assert.equal(stats.outcomes.unknown,1);
  } finally { restarted.close(); }
});

test('concurrent writers allocate each channel sequence once and roll back incompatible retries', async t => {
  const {dir,a}=fixture(t);
  const bin=fileURLToPath(new URL('../bin/room.mjs',import.meta.url));
  const call=promisify(execFile);
  const env={...process.env,ROOM_HOME:dir,ROOM_SESSION:'test:writer',CODEX_THREAD_ID:''};
  const posts=await Promise.all([1,2,3,4,5,6].map(i => call(process.execPath,
    [bin,'send','race','body '+i,'--id','race-'+i,'--json'],{env}).then(r=>JSON.parse(r.stdout))));
  assert.deepEqual(posts.map(m=>m.seq).sort((x,y)=>x-y),[1,2,3,4,5,6]);
  assert.ok(posts.every(m=>m.stored && m.wake==='none' && m.exit===0));
  await assert.rejects(call(process.execPath,[bin,'send','race','other','--id','race-1','--json'],{env}),
    e=>e.code===1 && JSON.parse(e.stdout).stored===false);
  assert.equal(a.channels.read('race').length,6);
});

test('post-commit dispatch errors carry the committed ID and sequence', async t=>{
  const {dir,a}=fixture(t);
  const recipient='codex:12345678-aaaa-4bad-8ddd-123456789abc';
  const db=new DatabaseSync(join(dir,'room.sqlite'));
  try {
    db.prepare('INSERT INTO peers VALUES (?)').run(recipient);
    db.exec("CREATE TRIGGER stop_test_claim BEFORE UPDATE OF delivery ON messages BEGIN SELECT RAISE(ABORT,'test write failure'); END");
  } finally {db.close();}
  await assert.rejects(a.send(recipient,'saved once','persisted'),
    error=>error.stored && error.id==='persisted' && error.seq===1 && error.exit===3 && error.wake==='unknown');
  assert.equal(a.read('persisted').body,'saved once');
  const bin=fileURLToPath(new URL('../bin/room.mjs',import.meta.url));
  await assert.rejects(promisify(execFile)(process.execPath,[bin,'dm',recipient,'saved once','--id','persisted','--json'],
    {env:{...process.env,ROOM_HOME:dir,ROOM_SESSION:a.session,CODEX_THREAD_ID:''}}),error=>{
    const out=JSON.parse(error.stdout);
    return error.code===3 && out.stored===true && out.id==='persisted' && out.seq===1 && out.wake==='unknown';
  });
});

test('idle requests commit atomically with their work and retrying completed work cannot rearm them', async t=>{
  const {a,b,c}=fixture(t);
  const options = {id:'idle-work',notifyWhenIdle:true};
  const arm = a.catalog.armDuringCommit.bind(a.catalog);
  a.catalog.armDuringCommit = (target,cause)=>{
    if(target===c.session)throw new Error('simulated subscription failure');
    arm(target,cause);
  };
  await assert.rejects(a.channels.send('idlejobs','@tool:b @{sample:external native id} work',options),/subscription failure/);
  assert.equal(a.channels.read('idlejobs').length,0);
  assert.equal(b.inbox().length,0);
  await b.catalog.activity('idle');
  assert.equal(a.inbox().length,0);
  a.catalog.armDuringCommit=arm;
  const task=await a.send(b.session,'work','direct-idle', {notifyWhenIdle:true});
  assert.equal(task.idle.cause,task.id);
  await b.catalog.activity('busy');
  await b.reply(task.id,'finished','answer-idle');
  await b.catalog.activity('idle');
  const notices=()=>a.inbox().filter(m=>m.body.startsWith('[Room idle notice]'));
  assert.equal(notices().length,1);
  assert.match(notices()[0].body,/finished/);
  await a.send(b.session,'work','direct-idle',{notifyWhenIdle:true});
  await b.catalog.activity('busy');await b.catalog.activity('idle');
  assert.equal(notices().length,1);
  await assert.rejects(a.send(b.session,'silent','skip-idle',{noWake:true,notifyWhenIdle:true}),/silent/);
  assert.throws(()=>a.read('skip-idle'),/not found/);
});
