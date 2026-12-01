import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, existsSync, fstatSync, lstatSync, mkdtempSync, openSync,
  readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { isReleaseVersion } from './maintenance.mjs';

const embeddedHelper = fileURLToPath(new URL('./windows-upgrade-helper.exe', import.meta.url));
const helperSource = fileURLToPath(new URL('./windows-upgrade-helper.cs', import.meta.url));

// The release build embeds this exact PE. Only development/source installs need their local compiler.
export function compileWindowsUpgradeHelper(outputPath) {
  if (process.platform !== 'win32') throw new Error('Build the Windows upgrade helper on a native Windows runner.');
  if (!isAbsolute(outputPath) || existsSync(outputPath)) throw new Error('A new absolute output path is required.');
  const windows = process.env.SystemRoot || 'C:\\Windows';
  const compiler = ['Framework64','Framework'].map(framework =>
    join(windows,'Microsoft.NET',framework,'v4.0.30319','csc.exe')).find(p => existsSync(p) && lstatSync(p).isFile());
  if (!compiler) throw new Error('Windows .NET Framework compiler unavailable.');
  const options = {windowsHide:true,timeout:45000,encoding:'utf8',stdio:['ignore','pipe','pipe']};
  try {
    execFileSync(compiler,['/nologo','/noconfig','/target:exe','/platform:anycpu','/optimize+',
      '/reference:System.dll','/reference:System.Xml.dll','/reference:System.Runtime.Serialization.dll',
      '/out:'+outputPath,helperSource],options);
    if (execFileSync(outputPath,['--version'],options).trim() !== 'room-windows-upgrader/1') {
      throw new Error('The compiled Windows upgrade helper failed its version check.');
    }
  } catch (error) {
    rmSync(outputPath,{force:true});
    const diagnostic = [error.stdout,error.stderr,error.message].find(v => typeof v==='string' && v.trim());
    throw new Error('Windows helper build failed: '+String(diagnostic).trim().slice(0,4096), {cause:error});
  }
  return outputPath;
}

function startupDiagnostic(path) {
  let fd;
  try {
    fd = openSync(path,'r');
    const size=fstatSync(fd).size, bytes=Buffer.alloc(Math.min(size,4096));
    readSync(fd,bytes,0,bytes.length,size-bytes.length);
    return bytes.toString('utf8').replace(/[\x00-\x1f\x7f]+/g,' ').trim();
  } catch { return ''; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function digestHex(value) {
  const hex = String(value).replace(/^sha256:/, '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hex)) throw new Error('Invalid Windows upgrade digest.');
  return hex;
}

// This step only stages verified bytes on the target volume; it never writes the live executable.
export async function stageWindowsUpgrade({target, bytes, digest, version, originalDigest}) {
  if (!isAbsolute(target) || basename(target).toLowerCase() !== 'room.exe' || !lstatSync(target).isFile()) {
    throw new Error('Expected an installed Room executable.');
  }
  if (!isReleaseVersion(version) || !Buffer.isBuffer(bytes)) {
    throw new Error('Invalid Windows upgrade asset.');
  }
  const next = digestHex(digest);
  if (createHash('sha256').update(bytes).digest('hex') !== next) throw new Error('Release digest mismatch.');
  const hash = createHash('sha256');
  for await (const part of createReadStream(target)) hash.update(part);
  const previous = hash.digest('hex');
  if (originalDigest && previous !== digestHex(originalDigest)) throw new Error('Room changed during the download.');
  const directory = mkdtempSync(join(dirname(target), '.room-upgrade-'));
  try {
    writeFileSync(join(directory,'candidate.exe'), bytes, {flag:'wx',mode:0o600});
    writeFileSync(join(directory,'request.json'), JSON.stringify({target, previous, next, version, pid:process.pid}),
      {flag:'wx',mode:0o600});
    writeFileSync(join(directory,'status.json'), JSON.stringify({state:'preparing',version}), {flag:'wx',mode:0o600});
    return directory;
  } catch (error) {
    rmSync(directory,{recursive:true,force:true});
    throw error;
  }
}

export async function scheduleWindowsUpgrade(options) {
  if (process.platform !== 'win32' || resolve(options.target).toLowerCase() !== resolve(process.execPath).toLowerCase()) {
    throw new Error('The Windows upgrade helper must be started by the installed Room executable.');
  }
  const directory = await stageWindowsUpgrade(options);
  const statusFile = join(directory,'status.json');
  const diagnostics = join(directory,'helper.stderr');
  let child, exited;
  try {
    let helper;
    if (process.versions.bun && process.env.ROOM_STANDALONE === '1') {
      if (!existsSync(embeddedHelper) || !lstatSync(embeddedHelper).isFile()) {
        throw new Error('The standalone release is missing its verified Windows upgrade helper.');
      }
      helper = embeddedHelper;
    } else {
      helper = compileWindowsUpgradeHelper(join(directory,'worker.exe'));
    }
    const fd = openSync(diagnostics,'wx',0o600);
    try {
      child = spawn(helper,[directory],{stdio:['ignore','ignore',fd],windowsHide:true,detached:true});
    } finally { closeSync(fd); }
    let stopped = false;
    let spawnFailure;
    exited = new Promise(resolveExit => {
      child.once('close',()=>{ stopped = true; resolveExit(); });
      child.once('error',error=>{ spawnFailure = error; stopped = true; resolveExit(); });
    });
    const deadline = Date.now()+15000;
    while (Date.now() < deadline) {
      let status;
      try { status = JSON.parse(readFileSync(statusFile,'utf8').replace(/^\uFEFF/,'')); }
      catch (error) {
        if (!stopped && ['ENOENT','EBUSY','EPERM','EACCES'].includes(error.code)) { await delay(50); continue; }
        throw error;
      }
      if (!stopped && status.state === 'waiting' && status.worker_pid === child.pid && status.version === options.version) {
        child.unref();
        return {updated:false,update_pending:true,pending_file:statusFile};
      }
      if (stopped || status.state !== 'preparing') {
        const explanation = status.reason || startupDiagnostic(diagnostics) || spawnFailure?.message ||
          ('Room helper exited with ' + (child.exitCode ?? child.signalCode ?? 'unknown status') + '.');
        throw new Error('Windows upgrade handoff failed: ' + explanation);
      }
      await delay(100);
    }
    throw new Error('Windows upgrade helper did not become ready. ' + startupDiagnostic(diagnostics));
  } catch (error) {
    // This process is still alive, so a correctly initialized helper cannot have started replacement.
    if (child?.pid && child.exitCode === null && !child.signalCode) child.kill();
    if (exited) await exited;
    rmSync(directory,{recursive:true,force:true});
    throw error;
  }
}
