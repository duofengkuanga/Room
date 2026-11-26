import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

test('release check can use the public API without gh and never suggests a downgrade', t => {
  const root = mkdtempSync(join(tmpdir(),'room-release-check-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'lib'));
  writeFileSync(join(root,'package.json'), JSON.stringify({version:'1.2.0'}));
  const file=join(root,'lib','maintenance.mjs');
  copyFileSync(new URL('../lib/maintenance.mjs',import.meta.url),file);
  const program=[
    'const {upgrade}=await import('+JSON.stringify(pathToFileURL(file).href)+');',
    'globalThis.fetch=async url=>{if(!url.endsWith("/repos/duofengkuanga/Room/releases/latest"))throw Error("unexpected URL");',
    'return {ok:true,json:async()=>({tag_name:process.env.TAG,assets:[]})};};',
    'console.log(JSON.stringify(await upgrade(true)));',
  ].join('\n');
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>key.toLowerCase()!=='path'));
  for(const [tag,available] of [['v1.1.99',false],['v1.2.0-beta.11',false],['v1.2.1',true]]) {
    const text=execFileSync(process.execPath,['--input-type=module','-e',program],{
      cwd:root,env:{...env,PATH:root,TAG:tag},encoding:'utf8'
    });
    assert.equal(JSON.parse(text).update_available,available);
  }
});
