import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acquireLock, atomicWriteFile, atomicWriteJson, safeUpdateJsonFile } from '../lib/fs-store.mjs';

test('atomicWriteFile and atomicWriteJson write private files without leaving temp files', t => {
  const dir = mkdtempSync(join(tmpdir(), 'room-fs-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const textPath = join(dir, 'nested', 'note.txt');
  atomicWriteFile(textPath, 'hello atomic\n', { mode: 0o600 });
  assert.equal(readFileSync(textPath, 'utf8'), 'hello atomic\n');
  assert.equal(statSync(textPath).mode & 0o777, 0o600);

  const jsonPath = join(dir, 'nested', 'state.json');
  atomicWriteJson(jsonPath, { ok: true, count: 2 }, { mode: 0o600 });
  assert.deepEqual(JSON.parse(readFileSync(jsonPath, 'utf8')), { ok: true, count: 2 });
  assert.equal(statSync(jsonPath).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(dir, 'nested')).filter(name => name.endsWith('.tmp')), []);
});

test('safeUpdateJsonFile validates JSON objects, refuses symlinks, and writes timestamped backups', t => {
  const dir = mkdtempSync(join(tmpdir(), 'room-safe-json-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const configPath = join(dir, 'config.json');
  const created = safeUpdateJsonFile(configPath, cur => ({ ...cur, enabled: true }));
  assert.deepEqual(created, { enabled: true });

  const updated = safeUpdateJsonFile(configPath, cur => ({ ...cur, port: 47890 }));
  assert.deepEqual(updated, { enabled: true, port: 47890 });
  const backups = readdirSync(dir).filter(name => name.startsWith('config.json.bak.'));
  assert.equal(backups.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, backups[0]), 'utf8')), { enabled: true });
  assert.equal(statSync(join(dir, backups[0])).mode & 0o777, 0o600);

  // Idempotent update does not create an extra backup file
  const noop = safeUpdateJsonFile(configPath, cur => ({ ...cur }));
  assert.deepEqual(noop, { enabled: true, port: 47890 });
  assert.equal(readdirSync(dir).filter(name => name.startsWith('config.json.bak.')).length, 1);

  const badArray = join(dir, 'array.json');
  writeFileSync(badArray, '[1, 2, 3]', { mode: 0o600 });
  assert.throws(() => safeUpdateJsonFile(badArray, x => x), /object/);

  const corrupt = join(dir, 'corrupt.json');
  writeFileSync(corrupt, '{bad json', { mode: 0o600 });
  assert.throws(() => safeUpdateJsonFile(corrupt, x => x), SyntaxError);
  assert.equal(readFileSync(corrupt, 'utf8'), '{bad json');

  const linkTarget = join(dir, 'real.json');
  const linkPath = join(dir, 'link.json');
  writeFileSync(linkTarget, '{"a":1}', { mode: 0o600 });
  symlinkSync(linkTarget, linkPath);
  assert.throws(() => safeUpdateJsonFile(linkPath, cur => ({ ...cur, b: 2 })), /non-regular/);
  assert.equal(readFileSync(linkTarget, 'utf8'), '{"a":1}');
});

test('acquireLock reclaims stale locks safely and cleans up on release', t => {
  const dir = mkdtempSync(join(tmpdir(), 'room-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const lockPath = join(dir, 'channel.lock');
  writeFileSync(lockPath, 'not-a-pid', { mode: 0o600 });
  const past = new Date(Date.now() - 5000);
  utimesSync(lockPath, past, past);

  const unlock = acquireLock(lockPath, { ROOM_LOCK_TIMEOUT_MS: '1000' });
  assert.equal(existsSync(lockPath), true);
  assert.equal(readFileSync(lockPath, 'utf8'), String(process.pid));
  unlock();
  assert.equal(existsSync(lockPath), false);
});
