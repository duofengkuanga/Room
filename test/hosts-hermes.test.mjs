import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Room } from '../lib/room.mjs';
import { cmuxCommand, resolveCmuxTarget } from '../integrations/hosts/cmux.mjs';

const plugin = fileURLToPath(new URL('../integrations/hosts/hermes/__init__.py', import.meta.url));
const sidecar = new URL('../integrations/hosts/hermes-sidecar.mjs', import.meta.url).href;

async function eventually(predicate) {
  for (let n=0;n<300;n++) {
    const result=predicate();
    if (result) return result;
    await delay(50);
  }
  assert.fail('Fixture did not acknowledge the event.');
}

test('Hermes SDK enrolls only the calling local session and uses an explicit native route', {
  skip: process.platform==='win32' || spawnSync('python3',['--version']).status!==0,
}, async t => {
  const home=mkdtempSync(join(tmpdir(),'room-host-hermes-'));
  t.after(()=>rmSync(home,{force:true,recursive:true}));
  const executable=join(home,'room');
  writeFileSync(executable,'#!'+process.execPath+'\nif(process.argv[2]!=="_hermes-mailbox")process.exit(2);import('+JSON.stringify(sidecar)+');',{mode:0o700});
  const child=spawn('python3',['-u','-c',[
    'import importlib.util,json,sys',
    's=importlib.util.spec_from_file_location("room_plugin",sys.argv[1])',
    'm=importlib.util.module_from_spec(s);s.loader.exec_module(m)',
    'class Host:',
    ' def register_command(self,k,handler,description): self.cmd=handler',
    ' def register_hook(self,*args): pass',
    ' def inject_message(self,text,role,session_key):',
    '  print(json.dumps({"key":session_key,"role":role,"text":text}),flush=True)',
    '  return session_key=="route-a"',
    'h=Host();m.register(h)',
    // A replacement mailbox can start before its exited predecessor's reader has finished cleanup.
    'receiver=h.cmd.__self__;stale=m.threading.Event();stale.set();receiver.pending["ses_a"]=stale',
    'for sid,key in [("ses_a","route-a"),("ses_b","route-b")]:',
    ' result=h.cmd("join",session_id=sid,session_key=key,platform="desktop");print(json.dumps({"join":sid,"result":result}),flush=True)',
    ' if sid=="ses_a":',
    '  assert receiver.pending[sid] is not stale',
    '  receiver.forget(sid,expected=stale)',
    'print(json.dumps({"remote":h.cmd("join",session_id="ses_m",session_key="remote",platform="telegram")}),flush=True)',
    'for line in sys.stdin:',
    ' if line.strip()=="leave":',
    '  h.cmd("leave",session_id="ses_a",session_key="route-a",platform="desktop");print(json.dumps({"left":True}),flush=True)',
    ' if line.strip()=="stop": break',
  ].join('\n'),plugin],{env:{...process.env,PYTHONDONTWRITEBYTECODE:'1',ROOM_BIN:executable, ROOM_HOME:home},
    stdio:['pipe','pipe','pipe']});
  const closed=new Promise(resolve=>child.once('exit',resolve));
  child.stderr.resume();
  const log=[];
  createInterface({input:child.stdout}).on('line',line=>log.push(JSON.parse(line)));
  const sender=new Room('tester:source',home);
  t.after(()=>sender.close());
  const entry=id=>sender.catalog.list().find(row=>row.address==='hermes:'+id);
  let checked=false;
  try {
    await eventually(()=>log.filter(event=>event.join).length===2);
    for (const id of ['ses_a','ses_b']) {
      assert.equal(log.find(event=>event.join===id)?.result,'Room address: hermes:'+id);
      assert.equal(entry(id).status,'available');
      assert.equal(entry(id).cwd,null);
      assert.ok(entry(id).pid>0);
    }
    assert.ok(!sender.peers().includes('hermes:ses_m'));
    const a=await sender.send('hermes:ses_a','approved');
    const b=await sender.send('hermes:ses_b','denied by host');
    await eventually(()=>log.some(x=>x.key==='route-b') && sender.read(a.id).delivery==='submitted');
    assert.equal(sender.read(b.id).delivery,'unknown');
    assert.ok(log.find(x=>x.key==='route-a').text.includes('tester:source'));
    assert.equal(log.find(x=>x.key==='route-b').role,'agent');
    child.stdin.write('leave\n');
    await eventually(()=>log.some(x=>x.left) && entry('ses_a').status==='offline');
    assert.equal(entry('ses_b').status,'available');
    const offline=await sender.send('hermes:ses_a','park this');
    await delay(500);
    assert.equal(sender.read(offline.id).delivery,'stored');
    checked=true;
  } finally {
    child.stdin.end('stop\n');
    const timer=setTimeout(()=>child.kill(),8000);
    const code=await closed;
    clearTimeout(timer);
    if (checked) {
      assert.equal(code,0);
      assert.equal(entry('ses_b').status,'offline');
      assert.equal(entry('ses_b').pid,null);
    }
  }
});

test('cmux routes an explicitly registered surface to an exact underlying Room session',t=>{
  const home=mkdtempSync(join(tmpdir(),'room-host-cmux-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const previous=Object.fromEntries(['ROOM_HOME','CMUX_SURFACE_ID','CMUX_WORKSPACE_ID','ROOM_CMUX_BIN','ROOM_SESSION'].map(k=>[k,process.env[k]]));
  t.after(()=>{for(const [key,v] of Object.entries(previous)) { if(v==null)delete process.env[key];else process.env[key]=v; }});
  Object.assign(process.env,{ROOM_HOME:home,CMUX_SURFACE_ID:'12345678-aaaa-4bbb-8ddd-123456789abc',ROOM_SESSION:'studio:test'});
  if (process.platform!=='win32') {
    const cmux=join(home,'cmux');
    Object.assign(process.env,{ROOM_CMUX_BIN:cmux,CMUX_WORKSPACE_ID:'44444444-0000-4000-8000-000000000000'});
    writeFileSync(cmux,'#!'+process.execPath+'\nconsole.log(JSON.stringify({caller:{workspace_id:process.env.CMUX_WORKSPACE_ID,surface_id:process.env.CMUX_SURFACE_ID,surface_ref:"surface:7"}}));',
      {mode:0o700});
  }
  const {surface,ref}=cmuxCommand(['join']);
  assert.equal(resolveCmuxTarget(surface),'studio:test');
  if (process.platform!=='win32') {
    assert.equal(ref,'surface:7');
    assert.equal(resolveCmuxTarget(ref),'studio:test');
    const id=process.env.CMUX_SURFACE_ID;
    process.env.CMUX_SURFACE_ID='xxxxxxxx';
    assert.equal(resolveCmuxTarget(ref),null);
    process.env.CMUX_SURFACE_ID=id;
  }
  assert.equal(resolveCmuxTarget('surface:other'),null);
  process.env.ROOM_SESSION='claude-code:other';
  assert.throws(()=>cmuxCommand(['join']),/excludes Claude Code/);
  process.env.ROOM_SESSION='studio:test';
  cmuxCommand(['leave']);
  assert.equal(resolveCmuxTarget(surface),null);
});
