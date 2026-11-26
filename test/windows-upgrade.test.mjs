import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { stageWindowsUpgrade, windowsPowerShellEnvironment } from '../lib/windows-upgrade.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = path => JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));

test('Windows PowerShell starts with only its inbox module directory and preserves policy', ()=>{
  const shell=join('system','WindowsPowerShell','v1.0','powershell.exe');
  const polluted={PSModulePath:'unrelated-pwsh7-modules',psmodulepath:'other',PSExecutionPolicyPreference:'AllSigned'};
  assert.deepEqual(windowsPowerShellEnvironment(shell,polluted),{
    PSModulePath:join(dirname(shell),'Modules'), PSExecutionPolicyPreference:'AllSigned',
  });
  assert.equal(polluted.PSModulePath,'unrelated-pwsh7-modules');
});

test('Windows upgrade staging verifies both files and keeps the executable untouched', async t=>{
  const home=mkdtempSync(join(tmpdir(),'room-update-fixture-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const target=join(home,'room.exe'), initial='fixture old executable', bytes=Buffer.from('fixture release bytes');
  writeFileSync(target,initial);
  const args={target,bytes,digest:'sha256:'+sha(bytes),originalDigest:sha(initial),version:'v1.0.1'};
  await assert.rejects(stageWindowsUpgrade({...args,digest:sha('other')}),/digest mismatch/);
  await assert.rejects(stageWindowsUpgrade({...args,originalDigest:sha('changed')}),/changed during/);
  assert.deepEqual(readdirSync(home),['room.exe']);
  const job=await stageWindowsUpgrade(args);
  assert.equal(readFileSync(target,'utf8'),initial);
  assert.deepEqual(readFileSync(join(job,'candidate.exe')),bytes);
  const manifest=read(join(job,'request.json'));
  assert.equal(manifest.previous,sha(initial));
  assert.equal(manifest.next,sha(bytes));
  assert.equal(manifest.target,target);
  assert.equal(read(join(job,'status.json')).state,'preparing');
});

test('native Windows helper replaces a disposable running executable after exit and rejects changed bytes', {
  skip:process.platform!=='win32', timeout:120000,
}, async t=>{
  const home=mkdtempSync(join(tmpdir(),'room-win-native-update-'));
  t.after(()=>rmSync(home,{recursive:true,force:true,maxRetries:8,retryDelay:100}));
  const binary=join(home,'room.exe');
  const helper=new URL('../lib/windows-upgrade.mjs',import.meta.url).href;
  for (const tamper of [false,true]) {
    copyFileSync(process.execPath,binary);
    const original=sha(readFileSync(binary));
    const replacement=Buffer.from('verified offline fixture payload');
    const childSource=[
      'import { scheduleWindowsUpgrade } from '+JSON.stringify(helper)+';',
      'const bytes=Buffer.from('+JSON.stringify(replacement.toString())+');',
      'const result=await scheduleWindowsUpgrade({target:process.execPath,bytes,digest:'+JSON.stringify(sha(replacement))+',version:"v1.0.1"});',
      'process.send(result);process.once("message",()=>process.exit(0));',
    ].join('\n');
    const child=spawn(binary,['--input-type=module','-e',childSource],{
      env:{...process.env,PSModulePath:join(home,'deliberately-unrelated-pwsh-modules')},
      stdio:['ignore','ignore','pipe','ipc'],
    });
    let errorText='';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data',part=>{errorText=(errorText+part).slice(-4096);});
    const ended=once(child,'close');
    try {
      const pending=await Promise.race([once(child,'message').then(([m])=>m),
        ended.then(([code,signal])=>{throw new Error('Upgrade holder exited ('+(code??signal)+'): '+errorText.trim());})]);
      assert.equal(pending.updated,false);
      assert.equal(pending.update_pending,true);
      assert.equal(read(pending.pending_file).state,'waiting');
      assert.equal(sha(readFileSync(binary)),original);
      if (tamper) writeFileSync(join(pending.pending_file,'..','candidate.exe'),'changed by fixture');
      child.send('exit');
      await ended;
      const deadline=Date.now()+30000;
      let state;
      do {
        state=read(pending.pending_file).state;
        if (!['waiting','preparing'].includes(state)) break;
        await delay(100);
      } while(Date.now()<deadline);
      assert.equal(state,tamper?'failed':'updated');
      assert.equal(sha(readFileSync(binary)),tamper?original:sha(replacement));
    } finally {
      if (child.exitCode===null && !child.signalCode) {child.kill();await ended;}
    }
  }
});
