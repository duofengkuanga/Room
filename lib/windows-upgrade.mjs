import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, existsSync, fstatSync, lstatSync, mkdtempSync, openSync,
  readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const helper = fileURLToPath(new URL('./windows-upgrade.ps1', import.meta.url));

export function windowsPowerShellEnvironment(powershell, inherited = process.env) {
  const env = Object.fromEntries(Object.entries(inherited).filter(([k]) => k.toLowerCase() !== 'psmodulepath'));
  // pwsh 7 and Windows PowerShell 5.1 ship different inbox modules. Preserve the parent's
  // execution policy while making the pinned Windows PowerShell executable load its own modules.
  env.PSModulePath = join(dirname(powershell), 'Modules');
  return env;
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
  if (!/^v?\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?$/i.test(version) || !Buffer.isBuffer(bytes)) {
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
  const powershell = join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  if (!existsSync(powershell) || !lstatSync(helper).isFile()) throw new Error('Room Windows upgrade helper is unavailable.');
  const directory = await stageWindowsUpgrade(options);
  const statusFile = join(directory,'status.json');
  const diagnostics = join(directory,'helper.stderr');
  let child, exited;
  try {
    const fd = openSync(diagnostics,'wx',0o600);
    try {
      child = spawn(powershell,['-NoLogo','-NoProfile','-NonInteractive','-File',helper,'-Directory',directory],
        {env:windowsPowerShellEnvironment(powershell),stdio:['ignore','ignore',fd],windowsHide:true,detached:true});
    } finally { closeSync(fd); }
    let stopped = false;
    let spawnFailure;
    exited = new Promise(resolveExit => {
      child.once('close',()=>{ stopped = true; resolveExit(); });
      child.once('error',error=>{ spawnFailure = error; stopped = true; resolveExit(); });
    });
    const deadline = Date.now()+15000;
    while (Date.now() < deadline) {
      const status = JSON.parse(readFileSync(statusFile,'utf8').replace(/^\uFEFF/,''));
      if (status.state === 'waiting') {
        child.unref();
        return {updated:false,update_pending:true,pending_file:statusFile};
      }
      if (stopped || status.state !== 'preparing') {
        const explanation = status.reason || startupDiagnostic(diagnostics) || spawnFailure?.message ||
          ('PowerShell exited with ' + (child.exitCode ?? child.signalCode ?? 'unknown status') + '.');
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
