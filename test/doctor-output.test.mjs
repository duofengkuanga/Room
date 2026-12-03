import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatDoctor } from '../lib/doctor-output.mjs';

const cli = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));

test('doctor uses a readable TTY report and keeps pipes and --json machine-readable', t => {
  const home = mkdtempSync(join(tmpdir(), 'room-doctor-ui-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const env = {
    ...process.env, HOME:home, XDG_CONFIG_HOME:join(home, '.config'), ROOM_HOME:join(home, '.room'),
    CODEX_HOME:join(home, '.codex'), PI_CODING_AGENT_DIR:join(home, '.pi', 'agent'),
    OPENCODE_CONFIG_DIR:join(home, '.config', 'opencode'), ROOM_SESSION:'', ROOM_VIA:'',
    CODEX_THREAD_ID:'', PI_SESSION_ID:'', HERMES_SESSION_ID:'', GROK_SESSION_ID:'', ANTIGRAVITY_CONVERSATION_ID:'',
  };
  const options = {cwd:home, env, encoding:'utf8'};
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], options).trim();
  const report = JSON.parse(run('doctor'));
  assert.equal(report.ok, false);
  assert.deepEqual(JSON.parse(run('doctor', '--human', '--json')), report);
  const human = run('doctor', '--human');
  assert.match(human, /0\/2 就绪/);
  assert.match(human, /room doctor --fix/);
  assert.match(human, /room agents/);
  assert.ok(!human.includes(home));
  const tty = '--import=data:text/javascript,' + encodeURIComponent("Object.defineProperty(process.stdout, 'isTTY', {value:true})");
  assert.equal(execFileSync(process.execPath, [tty, cli, 'doctor'], options).trim(), human);
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, [tty, cli, 'doctor', '--json'], options)), report);

  const fixed = run('doctor', '--fix', '--human');
  assert.match(fixed, /2\/2 就绪/);
  assert.doesNotMatch(fixed, /room doctor --fix/);
  const codexSkill = join(env.CODEX_HOME, 'skills', 'room', 'SKILL.md');
  writeFileSync(codexSkill, 'My custom skill');
  const conflict = run('doctor', '--human');
  assert.match(conflict, /文件冲突/);
  assert.ok(conflict.includes(codexSkill));
  assert.doesNotMatch(conflict, /room doctor --fix/);
  const resource = JSON.parse(run('doctor', '--human', '--json')).skills.find(skill => skill.path === codexSkill);
  assert.equal(resource.reason, 'conflict');
  rmSync(codexSkill);
  run('skill', 'install', '--agents', 'none');
  assert.match(run('doctor', '--human'), /未选择[\s\S]+room agents/);
});

test('doctor distinguishes resource problems and displays only safely escaped conflict paths', () => {
  const report = {
    ok:false, version:'1.0.0', node:'24.\x1b[31m15\x1b[0m.0', database:'ok', registered:3,
    agents:['codex','pi'], skills:[
      {agent:'codex', installed:true, path:'/private/skills/room/SKILL.md'},
      {agent:'pi', installed:true, path:'/private/skills/room/SKILL.md'},
      {agent:'pi', installed:false, reason:'missing', path:'/private/\x1b[2Jextensions/room.js'},
    ],
  };
  const output = formatDoctor(report);
  assert.match(output, /1\/2 就绪/);
  assert.match(output, /Pi\s+待处理\s+收件扩展\s+缺失/);
  assert.doesNotMatch(output, /\x1b|\/private|Room 技能/);

  const badDb = formatDoctor({...report, database:'bad\n\x1b[2Jdetail', agents:[], skills:[]});
  assert.match(badDb, /数据库\s+异常/);
  assert.doesNotMatch(badDb, /\x1b|detail|room doctor --fix/);

  const mixed = formatDoctor({...report, skills:[
    {agent:'codex', installed:false, reason:'outdated', path:'/old/skills/room/SKILL.md'},
    {agent:'pi', installed:false, reason:'conflict', path:'/custom/\x1b[2J\nsafe\u202e/room.js'},
  ]});
  assert.match(mixed, /Room 技能\s+需要更新/);
  assert.match(mixed, /收件扩展\s+文件冲突/);
  assert.ok(mixed.includes('/custom/\\u{1b}[2J\\u{a}safe\\u{202e}/room.js'));
  assert.doesNotMatch(mixed, /\/old|\x1b|\u202e|room doctor --fix/);
});
