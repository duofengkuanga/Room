import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

test('upgrade preserves check-only JSON scripts and accepts an explicit apply operation', t => {
  const root = mkdtempSync(join(tmpdir(), 'room-upgrade-cli-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  mkdirSync(join(root, 'bin'));
  mkdirSync(join(root, 'lib'));
  const cli = join(root, 'bin', 'room.mjs');
  copyFileSync(new URL('../bin/room.mjs', import.meta.url), cli);
  for (const module of ['identity', 'cli-help', 'session-output', 'terminal-output', 'maintenance-output']) {
    copyFileSync(new URL('../lib/' + module + '.mjs', import.meta.url), join(root, 'lib', module + '.mjs'));
  }
  writeFileSync(join(root, 'lib', 'maintenance.mjs'), 'export function upgrade(check) { return {check}; }');
  for (const [flags, check] of [[[], false], [['--json'], true], [['--check', '--json'], true], [['--apply', '--json'], false]]) {
    const stdout = execFileSync(process.execPath, [cli, 'upgrade', ...flags], {encoding:'utf8'});
    assert.deepEqual(JSON.parse(stdout), {check});
  }
  const conflict = spawnSync(process.execPath, [cli, 'upgrade', '--check', '--apply', '--json'], {encoding:'utf8'});
  assert.equal(conflict.status, 1);
  assert.match(JSON.parse(conflict.stdout).error, /Choose --check or --apply/);
});

test('release check can use the public API without gh and never suggests a downgrade', t => {
  const root = mkdtempSync(join(tmpdir(),'room-release-check-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'lib'));
  writeFileSync(join(root,'package.json'), JSON.stringify({version:'1.2.0'}));
  const file=join(root,'lib','maintenance.mjs');
  copyFileSync(new URL('../lib/maintenance.mjs',import.meta.url),file);
  copyFileSync(new URL('../lib/codex-rollout.mjs',import.meta.url),join(root,'lib','codex-rollout.mjs'));
  copyFileSync(new URL('../lib/fs-store.mjs',import.meta.url),join(root,'lib','fs-store.mjs'));
  copyFileSync(new URL('../lib/host-registry.mjs',import.meta.url),join(root,'lib','host-registry.mjs'));
  copyFileSync(new URL('../lib/identity.mjs',import.meta.url),join(root,'lib','identity.mjs'));
  copyFileSync(new URL('../lib/terminal-output.mjs',import.meta.url),join(root,'lib','terminal-output.mjs'));
  copyFileSync(new URL('../lib/process-owner.mjs',import.meta.url),join(root,'lib','process-owner.mjs'));
  const program=[
    'const {upgrade}=await import('+JSON.stringify(pathToFileURL(file).href)+');',
    'globalThis.fetch=async url=>{if(!url.endsWith("/repos/duofengkuanga/Room/releases/latest"))throw Error("unexpected URL");',
    'return {ok:true,json:async()=>({tag_name:process.env.TAG,assets:[]})};};',
    'console.log(JSON.stringify(await upgrade(true)));',
  ].join('\n');
  const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>key.toLowerCase()!=='path'));
  for(const [tag,available] of [['v1.1.99',false],['v1.2.0-beta.11',false],['v1.2.1',true],
    ['v1.2.0-rc.1+build.07',false],['1.2.1-0.01rc+build.07',true],['v1.2.0+build.03',false]]) {
    const text=execFileSync(process.execPath,['--input-type=module','-e',program],{
      cwd:root,env:{...env,PATH:root,TAG:tag},encoding:'utf8'
    });
    assert.equal(JSON.parse(text).update_available,available);
  }
  const runtime = join(root, 'room');
  const guard = [
    "import assert from 'node:assert/strict';",
    'const {upgrade}=await import('+JSON.stringify(pathToFileURL(file).href)+');',
    'process.execPath = ' + JSON.stringify(runtime) + ';',
    "const name = 'room-darwin-arm64';",
    "globalThis.fetch = async () => ({ok:true, json: async () => ({tag_name:'v2.0.0', assets:[{name, id:1, digest:'sha256:'+'a'.repeat(64)}]})});",
    'await assert.rejects(upgrade(false), /install manager/);',
  ].join('\n');
  execFileSync(process.execPath, ['--input-type=module','-e',guard], {cwd:root, env:{...env, PATH:root}});
  const unsupported = [
    "import assert from 'node:assert/strict';",
    'const {upgrade}=await import('+JSON.stringify(pathToFileURL(file).href)+');',
    "globalThis.fetch = () => assert.fail('Unexpected release lookup');",
    "for (const [platform,arch] of [['darwin','x64'],['linux','arm64']]) {",
    "  Object.defineProperty(process, 'platform', {value:platform});",
    "  Object.defineProperty(process, 'arch', {value:arch});",
    '  await assert.rejects(upgrade(true), /Apple Silicon Mac/);',
    '  await assert.rejects(upgrade(false), /Apple Silicon Mac/);',
    '}',
  ].join('\n');
  execFileSync(process.execPath, ['--input-type=module','-e',unsupported], {cwd:root, env:{...env, PATH:root}});
});
