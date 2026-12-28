import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('../install.sh', import.meta.url));
const tag = 'v0.3.1';

function installer(t, releaseTag = tag) {
  const root = mkdtempSync(join(tmpdir(), 'room-offline-install-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const release = join(root,'release'), prefix = join(root,'installation with spaces'), marker = join(root,'calls');
  const asset = 'room-darwin-arm64';
  mkdirSync(join(release,releaseTag), { recursive: true });
  const source = join(release,releaseTag,asset);
  const contents = Buffer.from(`#!/bin/sh
if [ "$*" = 'agents --pick' ]; then
  [ -t 0 ] && [ -t 2 ] && [ ! -t 1 ] || exit 1
  printf 'Picker [%s] > ' "$ROOM_TEST_SELECTION" >&2
  IFS= read -r answer || exit 1
  case "$answer" in
    q) exit 1 ;;
    empty-result) exit 0 ;;
    '') answer=$ROOM_TEST_SELECTION ;;
  esac
  printf '%s\\n' "$answer"
else
  printf '%s\\n' "$*" >> "$ROOM_TEST_LOG"
fi
`);
  const digest = createHash('sha256').update(contents).digest('hex');
  writeFileSync(source, contents);
  writeFileSync(source + '.sha256', digest + '  ' + asset + '\n');
  const target = join(prefix,'room');
  const env = { ...process.env, HOME:root, ROOM_INSTALL_DIR:'', ROOM_VERSION:'', ROOM_ASSET_DIR:'',
    ROOM_INSTALL_SKILLS:'', ROOM_TEST_LOG:marker, ROOM_TEST_SELECTION:'codex,agy' };
  const run = (args, extra = {}) => spawnSync('sh', [script,...args],
    { cwd:root, env:{ ...env,...extra }, encoding:'utf8' });
  return {root,release,prefix,marker,source,target,contents,digest,asset,env,run};
}

test('installer rejects Intel, Rosetta and non-macOS systems before fetching a release', t => {
  const s = installer(t);
  const bin = join(s.root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'uname'), '#!/bin/sh\ncase "$1" in -s) echo "$ROOM_TEST_OS" ;; -m) echo "$ROOM_TEST_ARCH" ;; esac\n', {mode:0o700});
  for (const tool of ['gh', 'curl']) {
    writeFileSync(join(bin, tool), '#!/bin/sh\necho download >> "$ROOM_TEST_LOG"\nexit 1\n', {mode:0o700});
  }
  for (const [os, arch, reason] of [['Darwin', 'x86_64', /native arm64 shell.*Rosetta/], ['Linux', 'aarch64', /Apple Silicon Mac/]]) {
    const result = s.run(['--install-dir', s.prefix], {PATH:bin + ':' + process.env.PATH, ROOM_TEST_OS:os, ROOM_TEST_ARCH:arch});
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, reason);
    assert.equal(existsSync(s.marker), false);
    assert.equal(existsSync(s.prefix), false);
  }
});

test('offline installer verifies bytes before installing and preserves unrelated destinations', t => {
  const s=installer(t);
  const args=['--version','0.3.1','--asset-dir',s.release,'--install-dir',s.prefix,'--binary-only'];
  const succeeds = (step, result) => assert.equal(result.status,0,
    step+' failed: '+(result.error?.message||'')+' '+result.stderr+' '+result.stdout);
  succeeds('installer help',s.run(['--help']));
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
  writeFileSync(s.source + '.sha256','0'.repeat(64));
  const corrupt=s.run([...args,'--replace']);
  assert.notEqual(corrupt.status,0); assert.match(corrupt.stderr,/SHA-256/i);
  assert.equal(readFileSync(s.target,'utf8'),'existing other tool');
  writeFileSync(s.source + '.sha256',s.digest);
  succeeds('explicit replacement',s.run([...args,'--replace']));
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

test('default user install registers skills and explicit preferences override the default', t => {
  const s = installer(t);
  const env = {ROOM_ASSET_DIR:s.release, ROOM_VERSION:tag};
  const installed = s.run([], env);
  assert.equal(installed.status, 0, installed.stderr);
  assert.ok(existsSync(join(s.root, '.local', 'bin', 'room')));
  assert.match(installed.stdout, /PATH/);
  assert.equal(readFileSync(s.marker, 'utf8'), 'skill install\n');
  const optOut = s.run([], {...env, ROOM_INSTALL_SKILLS:'0'});
  assert.equal(optOut.status, 0, optOut.stderr);
  const binaryOnly = s.run(['--binary-only'], {...env, ROOM_INSTALL_SKILLS:'1'});
  assert.equal(binaryOnly.status, 0, binaryOnly.stderr);
  assert.equal(readFileSync(s.marker, 'utf8'), 'skill install\n');
  const withSkills = s.run(['--with-skills'], {...env, ROOM_INSTALL_SKILLS:'0'});
  assert.equal(withSkills.status, 0, withSkills.stderr);
  assert.equal(readFileSync(s.marker, 'utf8'), 'skill install\nskill install\n');
});

test('explicit agent selections reach the new binary and invalid combinations preserve the old one', t => {
  const s = installer(t);
  const env = {ROOM_ASSET_DIR:s.release, ROOM_VERSION:tag, ROOM_INSTALL_DIR:s.prefix};
  for (const agents of ['pi,opencode', 'none']) {
    const installed = s.run(['--agents', agents], env);
    assert.equal(installed.status, 0, installed.stderr);
  }
  const calls = 'skill install --agents pi,opencode\nskill install --agents none\n';
  assert.equal(readFileSync(s.marker,'utf8'), calls);
  writeFileSync(s.target, 'old room');
  for (const args of [
    ['--agents','unknown'], ['--agents','pi,pi'], ['--agents','codex,'], ['--agents','pi\nagy'],
    ['--agents','none,pi'], ['--agents','pi','--binary-only'], ['--binary-only','--agents','pi'],
    ['--binary-only','--with-skills'], ['--agents','codex','--agents','pi']
  ]) {
    assert.notEqual(s.run(['--replace', ...args], env).status, 0);
    assert.equal(readFileSync(s.target,'utf8'), 'old room');
  }
  assert.notEqual(s.run(['--replace','--agents','pi'], {...env,ROOM_INSTALL_SKILLS:'0'}).status, 0);
  assert.equal(readFileSync(s.target,'utf8'), 'old room');
  assert.equal(readFileSync(s.marker,'utf8'), calls);
});

test('older releases can install binary-only but cannot apply agent selection', t => {
  const oldVersion = 'v0.1.2';
  const s = installer(t, oldVersion);
  const env = {ROOM_ASSET_DIR:s.release, ROOM_VERSION:oldVersion, ROOM_INSTALL_DIR:s.prefix};
  for (const args of [[], ['--agents','none'], ['--agents','pi']]) {
    const result = s.run(args, env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /tagged install.sh or --binary-only/);
    assert.equal(existsSync(s.prefix), false);
  }
  assert.equal(s.run(['--binary-only'], env).status, 0);
  assert.equal(existsSync(s.marker), false);
});

test('piped installation reads selections from its terminal and leaves everything in place on cancel', t => {
  const s = installer(t);
  const env = {...s.env, ROOM_TEST_INSTALLER:script, ROOM_INSTALL_DIR:s.prefix, ROOM_ASSET_DIR:s.release, ROOM_VERSION:tag};
  function runInTerminal(answer, extra = {}) {
    const scenario = `
      set timeout 5
      spawn -noecho sh -c {cat "$ROOM_TEST_INSTALLER" | sh -s -- --replace}
      if {$env(CI) eq ""} {
        expect {
          -exact {] > } {send -- $env(ROOM_TEST_INPUT)}
          timeout {exit 124}
        }
      }
      expect {
        eof {}
        timeout {exit 124}
      }
      exit [lindex [wait] 3]
    `;
    const result = spawnSync('/usr/bin/expect', ['-c', scenario], {
      cwd:s.root, env:{...env, CI:'', ROOM_TEST_INPUT:answer, ...extra}, encoding:'utf8', timeout:8000
    });
    assert.ifError(result.error);
    return {code:result.status, output:result.stdout + result.stderr};
  }
  const cancelled = runInTerminal('q\r');
  assert.match(cancelled.output, /Picker \[codex,agy\]/);
  assert.match(cancelled.output, /installation cancelled/);
  assert.notEqual(cancelled.code, 0);
  assert.equal(existsSync(s.prefix), false);
  assert.equal(existsSync(s.marker), false);
  const eof = runInTerminal('\x04');
  assert.notEqual(eof.code, 0);
  assert.match(eof.output, /installation cancelled/);
  assert.equal(existsSync(s.prefix), false);
  const empty = runInTerminal('empty-result\r');
  assert.notEqual(empty.code, 0);
  assert.match(empty.output, /installation cancelled/);
  assert.equal(existsSync(s.prefix), false);
  const chosen = runInTerminal('pi, opencode\r');
  assert.equal(chosen.code, 0, chosen.output);
  const retained = runInTerminal('\r', {ROOM_TEST_SELECTION:'pi'});
  assert.match(retained.output, /Picker \[pi\]/);
  assert.equal(retained.code, 0, retained.output);
  const ci = runInTerminal('', {CI:'true'});
  assert.equal(ci.code, 0, ci.output);
  assert.doesNotMatch(ci.output, /Picker \[/);
  assert.equal(readFileSync(s.marker,'utf8'), 'skill install --agents pi,opencode\nskill install --agents pi\nskill install\n');
});

test('POSIX installer repairs permissions only with explicit replacement', t => {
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

test('private release uses existing gh login and downloads the selected immutable asset', t => {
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
  assert.match(readFileSync(audit,'utf8'),/select\(\.name=="room-darwin-arm64"\)/);
  assert.match(readFileSync(audit,'utf8'),/application\/octet-stream.*releases\/assets\/42/);
  assert.equal(readFileSync(s.marker, 'utf8'), 'skill install\n');
});

test('POSIX first install never clobbers a different binary created between validation and publication', t=>{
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
  const assetUrl = releases + '/download/' + version.replace(/\+/g, '%2B') + '/' + s.asset;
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

test('anonymous POSIX install pins both public assets without a release API or a latest lookup', t => {
  const {s, run, audit, assetUrl} = publicInstaller(t);
  const result = run(['--version', tag]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(audit, 'utf8').trim().split('\n'), [assetUrl + '.sha256', assetUrl]);
  assert.deepEqual(readFileSync(s.target), s.contents);
  assert.equal(readFileSync(s.marker, 'utf8'), 'skill install\n');
});

test('latest public installation follows only a valid release tag in this repository', t => {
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

test('missing or mismatched public checksums leave the installed executable intact', t => {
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
