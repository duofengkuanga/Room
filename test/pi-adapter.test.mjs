import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Room } from '../lib/room.mjs';

function installedPi() {
  const roots = [];
  for (const dir of (process.env.PATH??'').split(delimiter)) {
    const bin=join(dir,'pi');
    if (existsSync(bin)) roots.push(dirname(realpathSync(bin)));
    roots.push(join(dir,'node_modules/@earendil-works/pi-coding-agent'));
  }
  for (const start of roots) {
    for (let dir=start; dirname(dir)!==dir; dir=dirname(dir)) {
      const file=join(dir,'package.json');
      if (!existsSync(file)) continue;
      try {
        const pkg=JSON.parse(readFileSync(file,'utf8'));
        if(pkg.name==='@earendil-works/pi-coding-agent' && typeof pkg.bin?.pi==='string') {
          return { path:join(dir,pkg.bin.pi),version:pkg.version };
        }
      } catch { /* Not an installed Pi package. */ }
    }
  }
  return null;
}
const pi=installedPi();

test('real Pi RPC registers the exact session, defers a channel mention while busy, then replies in its channel',
  { skip:pi?false:'Pi coding-agent is not installed on PATH.', timeout:45000 }, async t=>{
    const root=mkdtempSync(join(tmpdir(),'room-real-pi-')), home=join(root,'mail');
    const room=new Room('fixture:origin',home);
    const events=[];
    const env=Object.fromEntries(['PATH','HOME','USER','USERPROFILE','SYSTEMROOT','WINDIR','TMPDIR','TEMP','TMP','LANG','TERM']
      .filter(key=>process.env[key]).map(key=>[key,process.env[key]]));
    Object.assign(env,{ROOM_HOME:home,PI_CODING_AGENT_DIR:join(root,'pi'),PI_OFFLINE:'1',NO_COLOR:'1'});
    const fixture=fileURLToPath(new URL('./fixtures/pi/offline-provider.js',import.meta.url));
    const extension=fileURLToPath(new URL('../integrations/pi.js',import.meta.url));
    const child=spawn(process.execPath,[pi.path,'--mode','rpc','--no-session','--no-extensions','--no-skills',
      '--no-context-files','--no-prompt-templates','-e',fixture,'-e',extension,'--model','room-offline-fixture/fixture',
      '--tools','room_reply'],{cwd:root,env,stdio:['pipe','pipe','pipe']});
    const closed=new Promise(resolve=>child.once('close',resolve));
    let buffer='',stderr='';
    child.stderr.setEncoding('utf8').on('data',data=>{ stderr=(stderr+data).slice(-2000); });
    child.stdout.setEncoding('utf8').on('data',data=>{
      buffer+=data;
      for(let eol; (eol=buffer.indexOf('\n'))>=0;) {
        const line=buffer.slice(0,eol);buffer=buffer.slice(eol+1);
        try { events.push(JSON.parse(line)); } catch { /* Pi can print ordinary startup text. */ }
      }
    });
    child.stdin.on('error',()=>{});
    const rpc=(id,message)=>child.stdin.write(JSON.stringify({id,type:'prompt',message})+'\n');
    const waitFor=async (predicate,what)=>{
      const deadline=Date.now()+9000;
      while (!predicate()) {
        if(child.exitCode!==null || child.signalCode || Date.now()>deadline)
          throw new Error('Pi '+pi.version+' did not '+what+'. '+stderr);
        await delay(40);
      }
    };
    t.after(async()=>{
      if(child.exitCode===null&&!child.signalCode) {
        rpc('stop','/room-fixture-exit');
        const kill=setTimeout(()=>child.kill('SIGKILL'),2500);
        try { await closed; } finally { clearTimeout(kill); }
      }
      room.close();
      rmSync(root,{recursive:true,force:true});
    });
    let peer;
    await waitFor(()=>{
      peer=room.catalog.list().find(row=>row.host==='pi'&&row.pid===child.pid);
      return peer?.status==='idle';
    },'register the idle session');
    const status=()=>room.catalog.list().find(row=>row.address===peer.address)?.status;
    rpc('hold','ROOM-OFFLINE-HOLD');
    await waitFor(()=>status()==='busy','report its busy turn');
    const post=await room.channels.send('checks','@{'+peer.address+'} ROOM-OFFLINE-MENTION',{id:'pi-probe'});
    const note=post.deliveries[0];
    await waitFor(()=>room.read(note.id).delivery==='submitted','accept the follow-up while busy');
    assert.equal(room.inbox().length,0);
    writeFileSync(join(home,'release-fixture'),'');
    await waitFor(()=>room.inbox().length===1&&status()==='idle','reply and return to idle');
    const answer=room.inbox()[0];
    assert.equal(answer.sender,peer.address); assert.equal(answer.recipient,room.session);
    assert.equal(answer.body,'ROOM-OFFLINE-ANSWER'); assert.equal(answer.reply_to,note.id);
    assert.equal(answer.channel,'checks'); assert.equal(answer.reply_to_seq,1);
    assert.equal(room.channels.read('checks',{peek:true}).length,2);
    await waitFor(()=>events.some(e=>e.type==='tool_execution_end'&&e.toolName==='room_reply'&&!e.isError),'finish the real reply tool call');
    rpc('stop','/room-fixture-exit');
    await waitFor(()=>child.exitCode!==null || child.signalCode,'exit'); // The deadline also catches failed shutdown hooks.
    assert.equal(await closed,0);assert.equal(status(),'offline');
  });
