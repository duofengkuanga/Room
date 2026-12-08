import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Room } from '../lib/room.mjs';

const thread = 'ab12cd34-aaaa-4abc-8ccc-123456789abc';
const endpoint = 'ws://127.0.0.1:39112/';
function fixture(t, reply) {
  const dir=mkdtempSync(join(tmpdir(),'room-turn-fixture-'));
  const native=process.env.CODEX_THREAD_ID, ws=globalThis.WebSocket;
  const requests=[];
  class Simulator extends EventTarget {
    constructor(url) { super(); assert.equal(url,endpoint); queueMicrotask(()=>this.dispatchEvent(new Event('open'))); }
    answer(value) { queueMicrotask(()=>this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(value)}))); }
    send(text) {
      const request=JSON.parse(text);
      requests.push(request);
      if(request.method==='initialize') this.answer({id:request.id,result:{userAgent:'local test fixture'}});
      if(request.method==='turn/steer') reply(this,request);
    }
    close() { this.dispatchEvent(new Event('close')); }
  }
  process.env.CODEX_THREAD_ID=thread;
  globalThis.WebSocket=Simulator;
  const target=new Room('codex:'+thread,dir),sender=new Room('sample:sender',dir);
  t.after(()=>{
    sender.close();target.close();globalThis.WebSocket=ws;
    if(native===undefined)delete process.env.CODEX_THREAD_ID;else process.env.CODEX_THREAD_ID=native;
    rmSync(dir,{recursive:true,force:true});
  });
  return {target,sender,requests};
}

test('only a native owner grants its precise active turn at a literal loopback endpoint', async t=>{
  const {target,sender,requests}=fixture(t,(s,q)=>s.answer({id:q.id,result:{turnId:'turn-1'}}));
  assert.throws(()=>sender.reportTurn({endpoint,turnId:'turn-1'}),/current Codex/);
  for (const bad of ['ws://localhost:8020/','https://127.0.0.1:8020/','ws://192.0.2.1:8020/',
    'ws://a@127.0.0.1:8020/','ws://127.0.0.1:8020/?x=1','ws://127.0.0.1:8020/control']) {
    assert.throws(()=>target.reportTurn({endpoint:bad,turnId:'turn-1'}),/loopback/);
  }
  const grant=target.reportTurn({endpoint,turnId:'turn-1'});
  assert.equal(grant.active,true);assert.ok(grant.expires>Date.now());
  const message=await sender.send(target.session,'new work','one');
  assert.equal(message.delivery,'submitted');
  assert.deepEqual(requests.map(q=>q.method),['initialize','initialized','turn/steer']);
  const params=requests[2].params;
  assert.equal(params.threadId,thread);
  assert.equal(params.expectedTurnId,'turn-1');
  assert.match(params.input[0].text,/^\[Room 请求\] 来自 sample:sender · 私信 #1/);
  assert.match(params.input[0].text,/new work/);
  await sender.send(target.session,'new work','one');
  assert.equal(requests.length,3);
  await target.catalog.activity('offline');
  await target.catalog.activity('busy');
  const later=await sender.send(target.session,'after cleared grant','two');
  assert.equal(later.delivery,'deferred'); assert.equal(requests.length,3);
});

test('known stale turn falls back to the busy backlog without launching a second carrier', async t=>{
  const {target,sender,requests}=fixture(t,(s,q)=>s.answer({id:q.id,error:{code:-32600,message:'expectedTurnId mismatch'}}));
  target.reportTurn({endpoint,turnId:'old'});
  assert.equal((await sender.send(target.session,'task','task')).delivery,'deferred');
  assert.equal(requests.filter(r=>r.method==='turn/steer').length,1);
  target.reportTurn(null);
  assert.equal((await sender.send(target.session,'another task','other')).delivery,'deferred');
  assert.equal(requests.filter(r=>r.method==='turn/steer').length,1);
});

test('connection loss or wrong turn response after sending persists uncertainty and does not replay', async t=>{
  const {target,sender,requests}=fixture(t,(s,q)=>{
    if(q.params.expectedTurnId==='drop') return queueMicrotask(()=>s.close());
    s.answer({id:q.id,result:{turnId:'another-turn'}});
  });
  for(const turnId of ['drop','mismatch']) {
    target.reportTurn({endpoint,turnId});
    for(let i=0;i<2;i++) assert.equal((await sender.send(target.session,'test '+turnId,turnId)).delivery,'unknown');
  }
  assert.equal(requests.filter(r=>r.method==='turn/steer').length,2);
});

test('a pull adapter may acknowledge queue admission without claiming processing',async t=>{
  const {target,sender}=fixture(t,()=>assert.fail('no steer expected'));
  await target.send(sender.session,'work','pull');
  const row=sender.take();
  assert.throws(()=>sender.submitted(row.id,'completed'),/admission state/);
  sender.submitted(row.id,'queued');
  assert.equal(sender.read(row.id).delivery,'queued');
});
