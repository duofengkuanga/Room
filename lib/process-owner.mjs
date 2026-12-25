import { spawnSync } from 'node:child_process';

// A PID survives in the registry after a crash and may belong to another process.
function processStartedAt(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const result = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
    env: {...process.env, LC_ALL:'C', TZ:'UTC0'}, encoding:'utf8', timeout:1000,
  });
  if (result.status !== 0) return null;
  const output = result.stdout.trim();
  const started = Date.parse(output + ' GMT');
  return Number.isFinite(started) ? started : null;
}

export function processIdentity(pid) {
  const started = processStartedAt(pid);
  return started === null ? null : String(started);
}

// Status polling can repeatedly ask about the same worker, especially while it stops.
let lastLive;
export function processOwnsLease(pid, started, observedAt) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  // Room only spawns same-user processes; both ESRCH and EPERM (PID recycled to another UID) mean dead.
  try { process.kill(pid, 0); }
  catch { return false; }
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
