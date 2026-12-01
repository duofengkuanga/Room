import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.length !== 1 && args.length !== 2)
  throw new Error('Use node scripts/build-standalone.mjs <outfile> [bun-target].');
const output = resolve(args[0]),
  dir = mkdtempSync(join(tmpdir(), 'room-build-'));
const files = {};
function collect(path) {
  for (const entry of readdirSync(join(root, path), { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === '__pycache__' || entry.name === 'node_modules') continue;
    const relative = path + '/' + entry.name;
    if (entry.isDirectory()) collect(relative);
    else if (
      entry.isFile() &&
      (entry.name === 'LICENSE.upstream' || /\.(?:mjs|js|md|json|yaml|py|ps1|cs)$/i.test(entry.name))
    ) {
      files[relative] = readFileSync(join(root, relative)).toString('base64');
    }
  }
}
try {
for (const folder of ['bin', 'lib', 'skills', 'integrations']) collect(folder);
files['package.json'] = readFileSync(join(root, 'package.json')).toString('base64');
const windowsTarget = args[1] ? args[1].includes('windows') : process.platform === 'win32';
if (windowsTarget) {
  if (process.platform !== 'win32') throw new Error('Build Windows releases on a Windows runner to embed the verified update worker.');
  const { compileWindowsUpgradeHelper } = await import('../lib/windows-upgrade.mjs');
  const helper = join(dir, 'windows-upgrade-helper.exe');
  compileWindowsUpgradeHelper(helper);
  files['lib/windows-upgrade-helper.exe'] = readFileSync(helper).toString('base64');
}
const payload = JSON.stringify(files),
  id = createHash('sha256').update(payload).digest('hex');
const bootstrap = `
import {mkdirSync, mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync, renameSync, lstatSync, realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import {join, dirname} from 'node:path';
import {pathToFileURL} from 'node:url';
const files=${payload};
const cache=join(process.env.ROOM_RUNTIME_CACHE || join(homedir(),'.cache','room','runtime'));
mkdirSync(cache,{recursive:true,mode:0o700});
const st=lstatSync(cache);
if(!st.isDirectory() || (process.platform!=='win32' && process.getuid && (st.uid!==process.getuid() || (st.mode&0o022)))) throw Error('Unsafe Room runtime cache.');
const dest=join(cache,'${id}');
if(!existsSync(dest)) {
 const stage=mkdtempSync(join(cache,'unpack-'));
 try {
   for(const [name,text] of Object.entries(files)) {
     const f=join(stage,name);mkdirSync(dirname(f),{recursive:true,mode:0o700});writeFileSync(f,Buffer.from(text,'base64'),{mode:0o600});
   }
   try {renameSync(stage,dest);} catch(e) {if(!existsSync(dest))throw e;}
 } finally {rmSync(stage,{recursive:true,force:true});}
}
for(const [name,expected] of Object.entries(files)){
 const f=join(dest,name);
 if(!lstatSync(f).isFile()||!readFileSync(f).equals(Buffer.from(expected,'base64')))throw Error('Room runtime cache verification failed.');
}
process.env.ROOM_STANDALONE='1';
const helpers=['bin/room.mjs','integrations/lan/runner.mjs','integrations/hosts/agy.mjs'];
const runtime=realpathSync(dest);
const helper=helpers.find(p=>process.argv[2]===join(dest,p)||process.argv[2]===join(runtime,p));
const entry=join(runtime,helper||'bin/room.mjs');
if(helper)process.argv.splice(1,2,entry);
await import(pathToFileURL(entry).href);
`;
  const entry = join(dir, 'bootstrap.mjs');
  writeFileSync(entry, bootstrap);
  mkdirSync(dirname(output), { recursive: true });
  execFileSync(
    'bun',
    ['build', '--compile', ...(args[1] ? ['--target=' + args[1]] : []), entry, '--outfile', output],
    { stdio: 'inherit' }
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
