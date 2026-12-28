import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { isSupportedPlatform } from '../lib/identity.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.length !== 1)
  throw new Error('Use node scripts/build-standalone.mjs <outfile>.');
if (!isSupportedPlatform())
  throw new Error('Room builds require an Apple Silicon Mac and target bun-darwin-arm64.');
const output = resolve(args[0]),
  dir = mkdtempSync(join(tmpdir(), 'room-build-'));
const files = {};
function collect(path) {
  const entries = readdirSync(join(root, path), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === '__pycache__' || entry.name === 'node_modules') continue;
    const relative = path + '/' + entry.name;
    if (entry.isDirectory()) collect(relative);
    else if (
      entry.isFile() &&
      (entry.name === 'LICENSE.upstream' ||
        (relative.startsWith('skills/') && /\.md$/i.test(entry.name)) ||
        /\.(?:mjs|js|json|yaml|py)$/i.test(entry.name))
    ) {
      files[relative] = readFileSync(join(root, relative)).toString('base64');
    }
  }
}
try {
for (const folder of ['bin', 'lib', 'skills', 'integrations']) collect(folder);
files['package.json'] = readFileSync(join(root, 'package.json')).toString('base64');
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
if(!st.isDirectory() || st.uid!==process.getuid() || (st.mode&0o022)) throw Error('Unsafe Room runtime cache.');
const dest=join(cache,'${id}');
const manifestPath=join(dest,'.manifest.json');
function writeCache(){
 const stage=mkdtempSync(join(cache,'unpack-'));
 try {
   const manifest={};
   for(const [name,text] of Object.entries(files)) {
     const f=join(stage,name);
     mkdirSync(dirname(f),{recursive:true,mode:0o700});
     const buf=Buffer.from(text,'base64');
     writeFileSync(f,buf,{mode:0o600});
     const fst=lstatSync(f);
     manifest[name]=[buf.byteLength,fst.mtimeMs];
   }
   writeFileSync(join(stage,'.manifest.json'),JSON.stringify(manifest),{mode:0o600});
   try {renameSync(stage,dest);} catch(e) {if(!existsSync(dest))throw e;}
 } finally {rmSync(stage,{recursive:true,force:true});}
}
if(!existsSync(dest)) writeCache();
const dstSt=lstatSync(dest);
if(!dstSt.isDirectory() || dstSt.uid!==process.getuid() || (dstSt.mode&0o022)) throw Error('Room runtime cache verification failed.');
let fastOk=false;
try {
 const mst=lstatSync(manifestPath);
 if(mst.isFile() && mst.uid===process.getuid() && !(mst.mode&0o077)) {
   const manifest=JSON.parse(readFileSync(manifestPath,'utf8'));
   fastOk=Object.keys(files).every(name=>{
     const meta=manifest[name];
     if(!Array.isArray(meta)) return false;
     const fst=lstatSync(join(dest,name));
     return fst.isFile() && fst.uid===process.getuid() && !(fst.mode&0o077) && fst.size===meta[0] && fst.mtimeMs===meta[1];
   });
 }
} catch {}
if(!fastOk) {
 for(const [name,expected] of Object.entries(files)){
   const f=join(dest,name);
   if(!lstatSync(f).isFile()||!readFileSync(f).equals(Buffer.from(expected,'base64')))throw Error('Room runtime cache verification failed.');
 }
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
    ['build', '--compile', '--target=bun-darwin-arm64', entry, '--outfile', output],
    { stdio: 'inherit' }
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
