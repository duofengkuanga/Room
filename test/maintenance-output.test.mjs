import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatUpgrade } from '../lib/maintenance-output.mjs';

const cli = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));

test('help, maintenance and errors honor terminal output without changing machine-readable receipts', t => {
  const home = mkdtempSync(join(tmpdir(), 'room-maint-ui-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const env = {HOME:home, PATH:process.env.PATH, ROOM_HOME:join(home, 'room')};
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {cwd:home, env, encoding:'utf8'});
  const success = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  assert.match(success('help'), /会话[\s\S]*消息[\s\S]*安装和诊断/);
  assert.equal(success('help','dm'), success('dm','--help'));
  assert.equal(JSON.parse(success('help','dm','--json')).usage, success('dm','--help'));
  assert.match(success('help','dm'), /--no-wake/);
  assert.match(success('version','--human'), /Room .*Apple Silicon/);
  assert.equal(JSON.parse(success('version','--json','--human')).version, success('version'));
  assert.match(success('skill','install','--agents','codex,agy','--human'), /Codex[\s\S]*Antigravity CLI[\s\S]*\/skills reload/);
  assert.equal(JSON.parse(success('skill','install','--json')).length, 2);
  assert.match(success('skill','install','--agents','none','--human'), /未选择宿主/);
  const bad = run('read','--human','--','--json');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr,/Room 命令失败[\s\S]*room help read/);
  assert.equal(bad.stdout, '');
  const invalid = run('help','bad\x1b[2J','--human');
  assert.match(invalid.stderr,/未识别/);
  assert.doesNotMatch(invalid.stderr,/\x1b/);
  const stderrTTY = '--import=data:text/javascript,' + encodeURIComponent("Object.defineProperty(process.stderr, 'isTTY', {value:true})");
  const redirected = spawnSync(process.execPath, [stderrTTY, cli, 'help', 'bad\x1b[2J'], {cwd:home, env, encoding:'utf8'});
  assert.equal(redirected.status, 1);
  assert.doesNotMatch(redirected.stderr, /\x1b/);
  const hookError = run('agy', 'hook', 'session-start', '--bad-flag', '--json');
  assert.equal(hookError.status, 1);
  assert.equal(hookError.stdout, '');
  assert.match(hookError.stderr, /bad-flag/);
});

test('update display distinguishes a newer release, an updated checkout and a failed check', () => {
  const release = {current:'0.1.3',latest:'v0.1.4',update_available:true};
  assert.match(formatUpgrade(release), /有可用更新[\s\S]*room upgrade --apply/);
  const updated = formatUpgrade({...release,branch:'main',current:'abc',latest:'def',updated:true});
  assert.match(updated, /源码分支  main[\s\S]*原提交  abc[\s\S]*更新至  def/);
  assert.doesNotMatch(formatUpgrade({...release, update_available:false}), /--apply/);
  assert.match(formatUpgrade({current:'0.1.4',error:'network failed'}), /检查更新失败[\s\S]*network failed/);
});
