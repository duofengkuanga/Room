import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const binary = resolve(process.argv[2]);
assert.equal(execFileSync('/usr/bin/lipo', ['-archs', binary], {encoding:'utf8'}).trim(), 'arm64');
const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const temporary = mkdtempSync(join(tmpdir(), 'room-artifact-'));
const env = { ROOM_HOME: join(temporary, 'room'), ROOM_RUNTIME_CACHE: join(temporary, 'runtime') };
for (const name of ['PATH', 'HOME', 'TMP', 'TEMP', 'TMPDIR']) {
  if (process.env[name]) env[name] = process.env[name];
}
function invoke(session, ...args) {
  return execFileSync(binary, args, {
    env: { ...env, ROOM_SESSION: session }, cwd: temporary, encoding: 'utf8', timeout: 60000,
  }).trim();
}
try {
  assert.equal(invoke('fixture:a', 'version'), version);
  execFileSync('python3', [fileURLToPath(new URL('./check-picker.py', import.meta.url)), binary], {
    cwd: temporary, env, stdio:'inherit', timeout:60000,
  });
  assert.equal(JSON.parse(invoke('fixture:b', 'join', '--json')).address, 'fixture:b');
  const result = JSON.parse(invoke('fixture:a', 'dm', 'fixture:b', 'native fixture', '--id', 'smoke-id', '--no-wake', '--json'));
  assert.equal(result.stored, true);
  assert.equal(result.wake, 'skipped');
  assert.equal(JSON.parse(invoke('fixture:b', 'read', 'smoke-id', '--json')).body, 'native fixture');
  assert.match(invoke('fixture:b', 'inbox', '--human'), /私信 · fixture:a[\s\S]*native fixture[\s\S]*smoke-id/);
  assert.match(invoke('fixture:b', 'whoami', '--human'), /当前会话[\s\S]*fixture:b/);
  assert.match(invoke('fixture:b', 'stats', '--human'), /消息数  1/);
  const alias = join(temporary, 'alias');
  symlinkSync(temporary, alias);
  env.ROOM_RUNTIME_CACHE = join(alias, 'runtime');
  env.ROOM_AGY_BIN = join(temporary, 'agy');
  writeFileSync(env.ROOM_AGY_BIN, '#!/bin/sh\nexit 0\n', {mode:0o700});
  try { assert.equal(JSON.parse(invoke('fixture:a', 'agy', 'start', '--cwd', temporary)).ready, true); }
  finally { assert.equal(JSON.parse(invoke('fixture:a', 'agy', 'stop')).running, false); }
} finally {
  rmSync(temporary, {recursive: true, force: true});
}
const hash = createHash('sha256');
for await (const chunk of createReadStream(binary)) hash.update(chunk);
writeFileSync(binary + '.sha256', hash.digest('hex') + '  ' + basename(binary) + '\n');
