import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// A PID survives in the registry after a crash and may belong to another process.
function processStartedAt(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  let result;
  if (process.platform === 'win32') {
    const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
    {encoding:'utf8', windowsHide:true, timeout:2000});
  } else {
    result = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
      env: {...process.env, LC_ALL:'C', TZ:'UTC0'}, encoding:'utf8', timeout:1000,
    });
  }
  if (result.status !== 0) return null;
  const output = result.stdout.trim();
  const started = Date.parse(process.platform === 'win32' ? output : output + ' GMT');
  return Number.isFinite(started) ? started : null;
}

export function processIdentity(pid) {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
      const ticks = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19];
      const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return /^\d+$/.test(ticks) && boot ? boot + '/' + ticks : null;
    } catch { return null; }
  }
  const started = processStartedAt(pid);
  return started === null ? null : String(started);
}

// Status polling can repeatedly ask about the same worker, especially while it stops.
let lastLive;
export function processOwnsLease(pid, started, observedAt) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); }
  catch (error) { return error.code !== 'ESRCH'; }
  if (!started && !Number.isFinite(observedAt)) return true;
  const now = performance.now();
  if (lastLive?.pid === pid && lastLive.started === started && Object.is(lastLive.observedAt, observedAt) &&
      now < lastLive.until) return true;
  const actual = started ? processIdentity(pid) : processStartedAt(pid);
  // Legacy observations can come from filesystems with coarse timestamps.
  const live = actual === null || (started ? actual === started : actual <= observedAt + 2000);
  if (live) lastLive = {pid, started, observedAt, until:performance.now() + 1000};
  return live;
}
