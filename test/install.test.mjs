import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const windows = process.platform === 'win32';
const script = fileURLToPath(new URL(windows ? '../install.ps1' : '../install.sh', import.meta.url));
const tag = 'v0.3.1';

function installer(t, releaseTag = tag) {
  const root = mkdtempSync(join(tmpdir(), 'room-offline-install-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const release = join(root,'release'), prefix = join(root,'installation with spaces'), marker = join(root,'calls');
  const asset = 'room-' + process.platform + '-' + process.arch + (windows ? '.exe' : '');
  mkdirSync(join(release,releaseTag), { recursive: true });
  const source = join(release,releaseTag,asset);
  const contents = Buffer.from('#!/bin/sh\nprintf "%s\\n" "$*" >> "$ROOM_TEST_LOG"\n');
  const digest = createHash('sha256').update(contents).digest('hex');
  writeFileSync(source, contents);
  writeFileSync(source + '.sha256', digest + '  ' + asset + '\n');
  const target = join(prefix,windows ? 'room.exe' : 'room');
  const env = { ...process.env, HOME:root, USERPROFILE:root, ROOM_INSTALL_DIR:'', ROOM_VERSION:'', ROOM_ASSET_DIR:'',
    ROOM_INSTALL_SKILLS:'', ROOM_TEST_LOG:marker };
  const run = (args, extra = {}) => spawnSync(windows ? 'powershell.exe' : 'sh',
    windows ? ['-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File',script,...args] : [script,...args],
    { cwd:root, env:{ ...env,...extra }, encoding:'utf8' });
  return {root,release,prefix,marker,source,target,contents,digest,asset,run};
}

test('offline installer verifies bytes before installing and preserves unrelated destinations', t => {
  const s=installer(t);
  const args=windows ? ['-Version','0.3.1','-AssetDir',s.release,'-InstallDir',s.prefix,'-BinaryOnly']
    : ['--version','0.3.1','--asset-dir',s.release,'--install-dir',s.prefix,'--binary-only'];
  const succeeds = (step, result) => assert.equal(result.status,0,
    step+' failed: '+(result.error?.message||'')+' '+result.stderr+' '+result.stdout);
  succeeds('installer help',s.run([windows ? '-Help' : '--help']));
  assert.equal(existsSync(s.prefix),false);
  succeeds('first verified installation',s.run(args));
  assert.deepEqual(readFileSync(s.target),s.contents);
  assert.equal(existsSync(s.marker),false);
  const earlier = new Date('2001-04-05T00:00:00Z');
  utimesSync(s.target,earlier,earlier);
  const before = statSync(s.target);
  succeeds('reusing an identical executable',s.run(args));
  const after = statSync(s.target);
  assert.equal(after.ino,before.ino);
  assert.equal(after.mtimeMs,before.mtimeMs);
  writeFileSync(s.target,'existing other tool');
  assert.notEqual(s.run(args).status,0);
  const replace=windows?'-Replace':'--replace';
  writeFileSync(s.source + '.sha256','0'.repeat(64));
  const corrupt=s.run([...args,replace]);
  assert.notEqual(corrupt.status,0); assert.match(corrupt.stderr,/SHA-256/i);
  assert.equal(readFileSync(s.target,'utf8'),'existing other tool');
  writeFileSync(s.source + '.sha256',s.digest);
  succeeds('explicit replacement',s.run([...args,replace]));
  assert.deepEqual(readFileSync(s.target),s.contents);
});

test('installer accepts prerelease and build identifiers together and rejects malformed tags', t => {
  const version = '1.2.3-rc.4+build.007';
  const s = installer(t, 'v' + version);
  const env = {ROOM_INSTALL_DIR:s.prefix, ROOM_ASSET_DIR:s.release, ROOM_INSTALL_SKILLS:'0'};
  const valid = s.run([], {...env, ROOM_VERSION:version});
  assert.equal(valid.status, 0, valid.stderr);
  for (const value of ['01.2.3', '1.2.3-00', '1.2.3-rc..2', '1.2.3+foo_bar', '1.2.3-rc/4', '../bad']) {
    const invalid = s.run([], {...env, ROOM_VERSION:value});
    assert.notEqual(invalid.status, 0, value);
    assert.match(invalid.stderr, /invalid release tag/i);
  }
});

test('Windows anonymous pinned installs fetch both assets from the tag and reject a bad checksum', {skip:!windows}, t => {
  const s = installer(t);
  const fixture = join(s.root, 'anonymous.ps1');
  writeFileSync(fixture, [
    'param([string] $Pin, [switch] $Replace)',
    "$ErrorActionPreference = 'Stop'",
    "function global:gh { if ($args[0] -ne 'auth') { throw 'Unexpected gh call' }; $global:LASTEXITCODE = 1 }",
    "function Stop-RoomRest { throw 'Unexpected GitHub REST API call' }",
    'function Get-RoomFixture([string] $Uri, [string] $OutFile, [switch] $UseBasicParsing) {',
    '    if ($Uri -ceq $env:ROOM_TEST_URL) { [IO.File]::Copy($env:ROOM_TEST_SOURCE, $OutFile) }',
    '    elseif ($Uri -ceq "$env:ROOM_TEST_URL.sha256") { [IO.File]::Copy("$env:ROOM_TEST_SOURCE.sha256", $OutFile) }',
    '    else { throw "Unexpected download URL: $Uri" }',
    '}',
    'Set-Alias -Name Invoke-RestMethod -Value Stop-RoomRest',
    'Set-Alias -Name Invoke-WebRequest -Value Get-RoomFixture',
    '$installArgs = @{ BinaryOnly = $true; Replace = $Replace }',
    "if ($Pin) { $installArgs['Version'] = $Pin }",
    '& $env:ROOM_TEST_INSTALLER @installArgs',
  ].join('\n'));
  const run = (args, version = '') => spawnSync('powershell.exe',
    ['-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned','-File',fixture,...args], {
      encoding:'utf8', cwd:s.root, env:{...process.env, ROOM_ASSET_DIR:'', ROOM_INSTALL_DIR:s.prefix,
        ROOM_VERSION:version, ROOM_TEST_INSTALLER:script, ROOM_TEST_SOURCE:s.source,
        ROOM_TEST_URL:'https://github.com/duofengkuanga/Room/releases/download/' + tag + '/' + s.asset},
    });
  const installed = run(['-Pin', tag.slice(1)]);
  assert.equal(installed.status, 0, installed.stderr);
  assert.deepEqual(readFileSync(s.target), s.contents);
  writeFileSync(s.source + '.sha256', '0'.repeat(64));
  const corrupt = run(['-Replace'], tag);
  assert.notEqual(corrupt.status, 0);
  assert.match(corrupt.stderr, /SHA-256 digest mismatch/i);
  assert.deepEqual(readFileSync(s.target), s.contents);
});

test('default user install registers skills and explicit preferences override the default', t => {
  const s = installer(t);
  if (windows) {
    // Use a native test executable that records a real "skill install" invocation.
    const bytes = readFileSync(process.execPath);
    writeFileSync(s.source, bytes);
    writeFileSync(s.source + '.sha256', createHash('sha256').update(bytes).digest('hex'));
    writeFileSync(join(s.root, 'skill'), 'require("node:fs").appendFileSync(process.env.ROOM_TEST_LOG, "skill " + process.argv.slice(2).join(" ") + "\\n");');
  }
  const env = {ROOM_ASSET_DIR:s.release, ROOM_VERSION:tag};
  const installed = s.run([], env);
  assert.equal(installed.status, 0, installed.stderr);
  assert.ok(existsSync(join(s.root, '.local', 'bin', windows ? 'room.exe' : 'room')));
  assert.match(installed.stdout, /PATH/);
  assert.equal(readFileSync(s.marker, 'utf8'), 'skill install\n');
  const optOut = s.run([], {...env, ROOM_INSTALL_SKILLS:'0'});
  assert.equal(optOut.status, 0, optOut.stderr);
  const binaryOnly = s.run([windows ? '-BinaryOnly' : '--binary-only'], {...env, ROOM_INSTALL_SKILLS:'1'});
  assert.equal(binaryOnly.status, 0, binaryOnly.stderr);
  assert.equal(readFileSync(s.marker, 'utf8'), 'skill install\n');
  const withSkills = s.run([windows ? '-WithSkills' : '--with-skills'], {...env, ROOM_INSTALL_SKILLS:'0'});
  assert.equal(withSkills.status, 0, withSkills.stderr);
  assert.equal(readFileSync(s.marker, 'utf8'), 'skill install\nskill install\n');
});

test('POSIX installer repairs permissions only with explicit replacement', {skip:windows}, t => {
  const s=installer(t);
  const env={ROOM_INSTALL_DIR:s.prefix,ROOM_ASSET_DIR:s.release,ROOM_VERSION:tag};
  const r=s.run(['--with-skills'],env);
  assert.equal(r.status,0,r.stderr);
  assert.equal(readFileSync(s.marker,'utf8'),'skill install\n');
  chmodSync(s.target,0o600);
  const refused=s.run(['--binary-only'],env);
  assert.notEqual(refused.status,0);
  assert.match(refused.stderr,/not executable.*--replace/);
  const repaired=s.run(['--replace','--with-skills'],env);
  assert.equal(repaired.status,0,repaired.stderr);
  assert.equal(readFileSync(s.marker,'utf8'),'skill install\nskill install\n');
});

test('private release uses existing gh login and downloads the selected immutable asset', {skip:windows}, t => {
  const s=installer(t);
  const bin=join(s.root,'bin'), audit=join(s.root,'gh-calls'); mkdirSync(bin);
  writeFileSync(join(bin,'gh'),[
    '#!/bin/sh', 'printf "%s\\n" "$*" >> "$ROOM_TEST_AUDIT"',
    'case "$1" in',
    ' auth) exit 0 ;;',
    ' api) case "$*" in',
    '   *releases/latest*) printf "v0.3.1\\t42\\tsha256:%s\\n" "$ROOM_TEST_SHA" ;;',
    '   *releases/assets/42*) cat "$ROOM_TEST_ASSET" ;;',
    '   *) exit 8 ;; esac ;;',
    ' *) exit 9 ;; esac',
  ].join('\n'),{mode:0o700});
  const result=s.run(['--install-dir',s.prefix],{PATH:bin+':'+process.env.PATH,
    ROOM_TEST_AUDIT:audit,ROOM_TEST_ASSET:s.source,ROOM_TEST_SHA:s.digest});
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(readFileSync(s.target),s.contents);
  assert.match(readFileSync(audit,'utf8'),/application\/octet-stream.*releases\/assets\/42/);
  assert.equal(readFileSync(s.marker, 'utf8'), 'skill install\n');
});

test('POSIX first install never clobbers a different binary created between validation and publication', {skip:windows}, t=>{
  const s=installer(t);
  const bin=join(s.root,'race-bin'); mkdirSync(bin);
  // Inject the competing writer immediately after the stage is ready, before its atomic publication.
  writeFileSync(join(bin,'chmod'),[
    '#!/bin/sh','/bin/chmod "$@" || exit 1','printf "%s" "concurrent owner" > "$ROOM_TEST_TARGET"'
  ].join('\n'),{mode:0o700});
  const result=s.run(['--install-dir',s.prefix,'--version',tag,'--asset-dir',s.release],
    {PATH:bin+':'+process.env.PATH,ROOM_TEST_TARGET:s.target});
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/existing binary differs/i);
  assert.equal(readFileSync(s.target,'utf8'),'concurrent owner');
});

function publicInstaller(t, version = tag) {
  const s = installer(t, version);
  const bin = join(s.root, 'bin');
  const audit = join(s.root, 'curl-urls');
  const releases = 'https://github.com/duofengkuanga/Room/releases';
  const assetUrl = releases + '/download/' + version + '/' + s.asset;
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n', {mode:0o700});
  writeFileSync(join(bin, 'curl'), `#!/bin/sh
set -eu
while [ "$#" -gt 1 ]; do
  if [ "$1" = -o ]; then out=$2; shift; fi
  shift
done
printf '%s\\n' "$1" >> "$ROOM_TEST_AUDIT"
case "$1" in
  "$ROOM_TEST_LATEST") printf '%s' "$ROOM_TEST_REDIRECT" ;;
  "$ROOM_TEST_URL.sha256") cp "$ROOM_TEST_ASSET.sha256" "$out" ;;
  "$ROOM_TEST_URL") cp "$ROOM_TEST_ASSET" "$out" ;;
  *) exit 22 ;;
esac
`, {mode:0o700});
  const run = (args, redirect = '') => s.run(['--install-dir', s.prefix, ...args], {
    PATH:bin + ':' + process.env.PATH, ROOM_TEST_AUDIT:audit, ROOM_TEST_ASSET:s.source,
    ROOM_TEST_LATEST:releases + '/latest', ROOM_TEST_REDIRECT:redirect, ROOM_TEST_URL:assetUrl
  });
  return {s, run, audit, releases, assetUrl};
}

test('anonymous POSIX install pins both public assets without a release API or a latest lookup', {skip:windows}, t => {
  const {s, run, audit, assetUrl} = publicInstaller(t);
  const result = run(['--version', tag]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(audit, 'utf8').trim().split('\n'), [assetUrl + '.sha256', assetUrl]);
  assert.deepEqual(readFileSync(s.target), s.contents);
  assert.equal(readFileSync(s.marker, 'utf8'), 'skill install\n');
});

test('latest public installation follows only a valid release tag in this repository', {skip:windows}, t => {
  const {s, run, releases, audit, assetUrl} = publicInstaller(t, 'v1.2.3+build.7');
  for (const redirect of ['', 'https://example.org/tag/v1.2.3', 'https://github.com/other/Room/releases/tag/v1.2.3',
    releases + '/tag/v1.2.3/extra', releases + '/tag/v1.2.3?download=1']) {
    const invalid = run([], redirect);
    assert.notEqual(invalid.status, 0, redirect);
    assert.match(invalid.stderr, /redirect/i);
  }
  assert.equal(existsSync(s.target), false);
  writeFileSync(audit, '');
  const result = run([], releases + '/tag/v1.2.3%2Bbuild.7');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(audit, 'utf8').trim().split('\n'), [releases + '/latest', assetUrl + '.sha256', assetUrl]);
  assert.deepEqual(readFileSync(s.target), s.contents);
});

test('missing or mismatched public checksums leave the installed executable intact', {skip:windows}, t => {
  const {s, run} = publicInstaller(t);
  mkdirSync(s.prefix);
  writeFileSync(s.target, 'existing binary');
  for (const checksum of [null, '', s.digest + '  other-asset\n', '0'.repeat(64) + '  ' + s.asset + '\n']) {
    if (checksum === null) rmSync(s.source + '.sha256');
    else writeFileSync(s.source + '.sha256', checksum);
    const result = run(['--version', tag, '--replace']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /checksum|digest/i);
    assert.equal(readFileSync(s.target, 'utf8'), 'existing binary');
    assert.equal(existsSync(s.marker), false);
  }
});
