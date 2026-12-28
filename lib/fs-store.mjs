// Adapted from Open Cross-session, Copyright (c) 2026 leeguooooo, MIT. See ../integrations/lan/LICENSE.upstream.
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { processOwnsLease } from './process-owner.mjs';

export const ROOM_HOME_ENV = 'ROOM_HOME';
const LOCK_TIMEOUT_ENV = 'ROOM_LOCK_TIMEOUT_MS';
const LOCK_TIMEOUT_MS = 5000;
const LOCK_RETRY_MS = 25;
const LOCK_STALE_MIN_MS = 1000;

export function roomHome(env = process.env) {
  const home = env.ROOM_HOME || join(homedir(), '.room');
  if (!isAbsolute(home)) throw new Error('ROOM_HOME must be absolute.');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const dir = lstatSync(home);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o022) !== 0) {
    throw new Error('ROOM_HOME must be controlled by the current user.');
  }
  return home;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lockTimeoutMs(env = process.env) {
  const raw = env[LOCK_TIMEOUT_ENV];
  const parsed = raw === undefined ? NaN : Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : LOCK_TIMEOUT_MS;
}

export function isStaleLockFile(lockPath, now = Date.now()) {
  try {
    const observed = statSync(lockPath);
    const oldEnough = now - observed.mtimeMs > LOCK_STALE_MIN_MS;
    if (!oldEnough) return { stale: false, observed };
    const rawHolder = readFileSync(lockPath, 'utf8');
    const holder = Number(rawHolder);
    const dead = rawHolder.trim() === '' || !Number.isInteger(holder) || holder <= 0 || !processOwnsLease(holder, null, observed.mtimeMs);
    return { stale: dead, observed };
  } catch {
    return { stale: false, observed: null };
  }
}

export function acquireLock(lockPath, env = process.env) {
  const deadline = Date.now() + lockTimeoutMs(env);
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeFileSync(fd, String(process.pid));
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          unlinkSync(lockPath);
        } catch {}
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const { stale, observed } = isStaleLockFile(lockPath);
      if (stale && observed) {
        const claim = `${lockPath}.break.${process.pid}.${randomUUID()}`;
        try {
          renameSync(lockPath, claim);
          if (statSync(claim).ino === observed.ino) {
            unlinkSync(claim);
          } else {
            try {
              linkSync(claim, lockPath);
            } catch {}
            unlinkSync(claim);
          }
        } catch {}
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`channel lock timeout: ${lockPath}`);
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }
}

export function atomicWriteFile(targetPath, data, { mode = 0o600, publish = renameSync } = {}) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, data, { flag: 'wx', mode });
    chmodSync(tmp, mode);
    publish(tmp, targetPath);
  } finally {
    try {
      unlinkSync(tmp);
    } catch {}
  }
}

export function atomicWriteJson(targetPath, value, { mode = 0o600, publish = renameSync, pretty = true } = {}) {
  const json = pretty ? `${JSON.stringify(value, null, 2)}\n` : `${JSON.stringify(value)}\n`;
  atomicWriteFile(targetPath, json, { mode, publish });
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function safeUpdateJsonFile(targetPath, mutator, { mode = 0o600, backup = true, pretty = true } = {}) {
  let current = {};
  let currentRaw = null;
  let exists = false;
  let stat;
  try {
    stat = lstatSync(targetPath);
    exists = true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (exists) {
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refusing to update non-regular JSON file: ${targetPath}`);
    }
    currentRaw = readFileSync(targetPath, 'utf8');
    const parsed = JSON.parse(currentRaw);
    if (!isPlainObject(parsed)) {
      throw new Error(`JSON config must be an object: ${targetPath}`);
    }
    current = parsed;
  }
  const next = mutator(current);
  if (!isPlainObject(next)) {
    throw new Error(`Updated JSON config must be an object: ${targetPath}`);
  }
  const nextJson = pretty ? `${JSON.stringify(next, null, 2)}\n` : `${JSON.stringify(next)}\n`;
  if (exists && currentRaw === nextJson) {
    return next;
  }
  if (exists && backup) {
    const stamp = Date.now();
    const backupPath = `${targetPath}.bak.${stamp}`;
    let targetBackup = backupPath;
    try {
      lstatSync(backupPath);
      targetBackup = `${backupPath}.${randomUUID().slice(0, 8)}`;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    atomicWriteFile(targetBackup, currentRaw, { mode: 0o600 });
  }
  atomicWriteFile(targetPath, nextJson, { mode });
  return next;
}
