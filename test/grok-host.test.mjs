import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { constants, copyFileSync, mkdtempSync, realpathSync, rmSync, chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { deliverGrok, findGrokLeaders, listGrokSessions } from '../integrations/hosts/grok.mjs';
import { selectWindowsGrokPipe, streamFromVerifiedPipe, sidToString } from '../integrations/hosts/grok-win.mjs';

const uuid = 'e094f851-f11c-4de0-867d-2e11b2fd0e41';

test('Linux rejects a same-UID socket and lock owned by a non-Grok executable', {
  skip: process.platform !== 'linux',
}, async t => {
  const home = mkdtempSync(join('/tmp','room-grok-identity-'));
  const socket = join(home,'leader.sock');
  const server = createServer();
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    rmSync(home,{recursive:true,force:true});
  });
  await new Promise((resolve,reject) => server.once('error',reject).listen(socket,resolve));
  chmodSync(socket,0o600);
  writeFileSync(join(home,'leader.lock'),String(process.pid),{mode:0o600});
  assert.deepEqual(findGrokLeaders({GROK_HOME:home}),[]);
});

test('Windows Grok pipe authenticates the exact retained handle before any frame is written', async()=>{
  const user='S-1-5-21-777';
  const facts={serverPid:123,pipeOwnerSid:user,serverUserSid:user,serverImagePath:'C:\\tools\\grok.exe'};
  const name='grok-leader-0000000000000123', other='grok-leader-0000000000000124';
  function fixture(values) {
    const closed=[],writes=[];
    const api={currentUserSid:()=>user, open(path) {
      const key=path.split('\\').at(-1), identity=values[key];
      if (!identity) return null;
      return {facts:()=>identity,close:()=>closed.push(key),available:()=>0,
        write(data) {const taken=Math.min(data.length,2);writes.push([key,data.subarray(0,taken).toString()]);return taken;}};
    }};
    return {closed,writes,api};
  }
  for(const delta of [{serverPid:456},{serverUserSid:'S-1-5-21-99'},{pipeOwnerSid:'S-1-5-21-99'},
    {serverImagePath:'C:\\tools\\other.exe'},{serverImagePath:null},{pipeOwnerSid:null}]) {
    const f=fixture({[name]:{...facts,...delta}});
    assert.throws(()=>selectWindowsGrokPipe(123,f.api,[name]),/No unique/);
    assert.deepEqual(f.closed,[name]);
    assert.deepEqual(f.writes,[]);
  }
  const duplicates=fixture({[name]:facts,[other]:facts});
  assert.throws(()=>selectWindowsGrokPipe(123,duplicates.api,[name,other]),/No unique/);
  assert.deepEqual(duplicates.closed,[name,other]);
  assert.deepEqual(duplicates.writes,[]);
  const valid=fixture({[name]:{...facts,pipeOwnerSid:'S-1-5-32-544'},[other]:{...facts,serverPid:987}});
  const handle=selectWindowsGrokPipe(123,valid.api,['another-application',other,name]);
  assert.deepEqual(valid.closed,[other]);
  const socket=streamFromVerifiedPipe(handle);
  await new Promise((ok,fail)=>socket.write(Buffer.from('abc'),err=>err?fail(err):ok()));
  assert.deepEqual(valid.writes,[[name,'ab'],[name,'c']]);
  const done=once(socket,'close');socket.destroy();await done;
  assert.deepEqual(valid.closed,[other,name]);
  assert.equal(sidToString(Buffer.from([1,2,0,0,0,0,0,5,32,0,0,0,32,2,0,0]),0),'S-1-5-32-544');
  assert.equal(sidToString(Buffer.alloc(5),0),null);
});

// Use the real OS PID/name, lock and socket checks; no host files or installed Grok are used.
const childProgram = [
  "const net=require('node:net'),fs=require('node:fs'),p=require('node:path');",
  "if(process.platform==='linux') process.title='fixture-worker';",
  'const dir=process.cwd(), uuid=process.env.FIXTURE_ID; let mode="queued", prompts=0, unexpected=0, received={};',
  'const path=p.join(dir,"leader.sock"); const server=net.createServer(sock=>{',
  'let bytes=Buffer.alloc(0); sock.on("error",()=>{});',
  'function send(v){ const b=Buffer.from(JSON.stringify(v)), n=Buffer.alloc(4); n.writeUInt32BE(b.length); sock.write(Buffer.concat([n,b])); }',
  'function acp(v){send({type:"acp",payload:JSON.stringify(v)});} ',
  'sock.on("data",chunk=>{bytes=Buffer.concat([bytes,chunk]);while(bytes.length>=4){',
  'const len=bytes.readUInt32BE();if(bytes.length<4+len)break;const packet=JSON.parse(bytes.subarray(4,4+len));bytes=bytes.subarray(4+len);',
  'if(packet.type==="register"){received.client=packet.client_type;send({type:"registered",leader_protocol_version:mode==="old"?2:1,ready:false});send({type:"leader_ready"});continue;}',
  'const rpc=JSON.parse(packet.payload);if(rpc.method==="_x.ai/sessions/list"){',
  'const good={sessionId:uuid,resident:true,activity:"idle",origin:{kind:"local"},cwd:dir};',
  'acp({id:rpc.id,result:{result:{sessions:[good,...(mode==="duplicate"?[good]:[]),{...good,origin:{kind:"remote"}},{...good,resident:false}]}}});continue;}',
  'if(rpc.method!=="session/prompt"){unexpected++;continue;}',
  'prompts++;received.prompt=rpc.params;',
  'acp({id:800,method:"session/request_permission",params:{}});',
  'if(mode==="drop"){sock.destroy();continue;}',
  'const id=rpc.params._meta.promptId;',
  'if(mode==="reject"){acp({id:rpc.id,error:{code:-32602,message:"rejected"}});continue;}',
  'if(mode==="complete"){acp({id:rpc.id,result:{stopReason:"end_turn",_meta:{promptId:id}}});continue;}',
  'acp({method:"x.ai/queue/changed",params:{sessionId:uuid,entries:[{id:mode==="wrong"?"other":id}]}});',
  '}});});',
  'server.listen(path,()=>{fs.chmodSync(path,0o600);fs.writeFileSync(p.join(dir,"leader.lock"),String(process.pid),{mode:0o600});process.send({ready:true});});',
  'process.on("message",msg=>{mode=msg.mode;process.send({prompts,unexpected,received});});',
  'process.on("SIGTERM",()=>server.close(()=>process.exit(0)));',
].join('\n');

test('Grok leader adapter uses a resident same-user session and an exact correlated queue receipt', {
  skip: process.platform === 'win32',
}, async t => {
  const base = Buffer.byteLength(tmpdir()) < 65 ? tmpdir() : '/tmp';
  const home = mkdtempSync(join(base,'room-grok-')), exe = join(home,'grok');
  copyFileSync(realpathSync(process.execPath),exe,constants.COPYFILE_FICLONE);
  const child=spawn(exe,['-e',childProgram],{cwd:home,env:{PATH:process.env.PATH,FIXTURE_ID:uuid},
    stdio:['ignore','ignore','ignore','ipc']});
  t.after(async()=>{
    if(child.exitCode===null && !child.signalCode) {
      const done=once(child,'exit');child.kill();await done;
    }
    rmSync(home,{recursive:true,force:true});
  });
  await Promise.race([once(child,'message'),once(child,'exit').then(()=>{throw new Error('fixture exited');})]);
  const options={env:{GROK_HOME:home},timeoutMs:300};
  assert.deepEqual(findGrokLeaders(options.env),[{path:join(home,'leader.sock'),pid:child.pid}],
    'identify the fixture by its executable and UID before any protocol request');
  const mode=async value=>{
    const reply=once(child,'message');child.send({mode:value});return (await reply)[0];
  };
  const message={id:'job-1',sender:'review:a',recipient:'grok:'+uuid,body:'Review this patch.',reply_to:null};
  const roster=await listGrokSessions(options);
  assert.deepEqual(roster.sessions.map(s=>s.id),[uuid]);
  await mode('duplicate');
  assert.deepEqual((await listGrokSessions(options)).sessions,[]);
  assert.equal((await deliverGrok(message,options)).delivery,'unavailable');
  await mode('queued');
  assert.equal((await deliverGrok(message,options)).delivery,'queued');
  let observed=await mode('complete');
  assert.equal(observed.received.client,'room');
  assert.equal(observed.received.prompt.sessionId,uuid);
  assert.equal(observed.received.prompt._meta.sendNow,false);
  assert.match(observed.received.prompt.prompt[0].text,/from review:a/);
  assert.equal((await deliverGrok(message,options)).delivery,'submitted');
  await mode('wrong');
  assert.equal((await deliverGrok(message,options)).delivery,'unknown');
  await mode('drop');
  assert.equal((await deliverGrok(message,options)).delivery,'unknown');
  await mode('reject');
  assert.equal((await deliverGrok(message,options)).delivery,'unavailable');
  await mode('old');
  assert.equal((await deliverGrok(message,options)).delivery,'unavailable');
  observed=await mode('queued');
  assert.equal(observed.prompts,5);
  assert.equal(observed.unexpected,0);
  chmodSync(join(home,'leader.lock'),0o666);
  assert.deepEqual(findGrokLeaders(options.env),[]);
  assert.equal((await deliverGrok(message,options)).delivery,'unavailable');
});
