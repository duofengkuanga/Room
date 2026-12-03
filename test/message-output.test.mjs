import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { formatMessage, formatReceipt } from '../lib/message-output.mjs';

const cli = fileURLToPath(new URL('../bin/room.mjs', import.meta.url));

test('human messaging shows unread previews, full sanitized text, replies and per-recipient outcomes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'room-message-ui-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const env = {HOME:dir, ROOM_HOME:join(dir,'data'), PATH:process.env.PATH};
  const invoke = (session, ...args) => execFileSync(process.execPath, [cli, ...args], {
    env:{...env, ROOM_SESSION:session}, cwd:dir, encoding:'utf8',
  }).trimEnd();
  const writer = 'sample:writer', reader = 'sample:reader';
  invoke(reader, 'join');
  assert.match(invoke(reader, 'take', '--human'), /暂无可领取/);
  assert.match(invoke(reader, 'inbox', '--human'), /没有未读/);
  assert.match(invoke(reader, 'read', 'empty', '--human'), /暂无新消息/);
  const body = 'line one\nline two\x1b[31m' + 'x'.repeat(120);
  const sent = invoke(writer, 'dm', reader, body, '--id','example-id','--human');
  assert.match(sent, /已保存 · 等待领取/);
  assert.match(sent, /消息  example-id/);
  assert.match(sent, /目标  sample:reader/);
  assert.doesNotMatch(sent, /#dm-/);
  assert.match(invoke(writer,'dm',reader,body,'--id','example-id','--human','--verbose'), /#dm-[a-f0-9]{40}  序号 1/);
  const preview = invoke(reader, 'inbox', '--human');
  const [head, summary, id] = preview.split('\n');
  assert.equal(head, '私信 · sample:writer · 1 条未读');
  assert.match(summary, /^line one line two\\u\{1b\}\[31mx+…$/);
  assert.equal(id, '消息 ID  example-id');
  assert.doesNotMatch(preview, /dm-[a-f0-9]{40}/);
  assert.match(invoke(reader,'inbox','--verbose','--human'), /频道  #dm-[a-f0-9]{40}  序号 1/);
  const raw = JSON.parse(invoke(reader, 'inbox'));
  assert.equal(raw[0].body, body);
  const threads = JSON.parse(invoke(reader, 'inbox','--human','--json'));
  assert.deepEqual(Object.keys(threads[0]), ['channel','unread','lastSeq','lastFrom','lastAt']);
  const full = invoke(reader, 'read','example-id','--human');
  assert.ok(full.includes('line one\nline two\\u{1b}[31m' + 'x'.repeat(120)));
  assert.match(invoke(reader, 'take', '--human'), /已领取 · 待处理/);
  assert.match(invoke(reader, 'reply','example-id','已检查','--no-wake','--human'), /回复消息  example-id/);
  assert.match(invoke(writer, 'dm','sample:not-enrolled','wait','--human'), /已停靠/);
  const batchFile = join(dir,'tasks.json');
  writeFileSync(batchFile, JSON.stringify(['first', 'second']));
  assert.match(invoke(writer, 'dm',reader,'--batch',batchFile,'--no-wake','--human'), /静默发送\n批量任务  2 项/);

  const post = '@sample:reader ask\nfollow-up\x1b[0m';
  const receipt = invoke(writer, 'send','build',post,'--id','public-id','--human');
  assert.match(receipt, /频道投递汇总  留存／待领取/);
  assert.match(receipt, /接收方\n  sample:reader  等待领取/);
  assert.match(invoke(reader, 'inbox','--human'), /#build · sample:writer · 1 条未读\n@sample:reader ask follow-up/);
  const reply = invoke(reader, 'send','build','done','--reply-to','1','--human');
  assert.match(reply, /回复序号  1/);
  const stats = invoke(writer,'stats','build','--human');
  assert.match(stats, /消息数  2\n投递次数  2/);
  assert.match(stats, /投递结果  留存／待领取 2/);
  assert.match(stats, /批量消息  0 条，包含 0 项任务/);
  const peek = invoke(writer, 'read','build','--peek','--include-self','--since','0','--human');
  assert.ok(peek.includes('@sample:reader ask\nfollow-up\\u{1b}[0m'));
  assert.match(peek, /接收方\n  sample:reader  等待领取/);
  const watcher = spawn(process.execPath, [cli,'watch','build','--since','0','--human'], {
    env:{...env, ROOM_SESSION:'sample:observer'}, cwd:dir, timeout:5000,
  });
  const ended = once(watcher, 'close');
  let text = '';
  for await (const chunk of watcher.stdout) {
    text += chunk;
    if (text.includes('回复 #1')) watcher.kill('SIGTERM');
  }
  assert.equal((await ended)[0], 0);
  const lines = text.trimEnd().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /序号 1  sample:writer  @sample:reader ask\\u\{a\}follow-up\\u\{1b\}/);
  assert.match(lines[1], /序号 2  sample:reader  回复 #1  done/);
});

test('remote receipts distinguish an accepted turn, confirmed storage, uncertain storage and conflict', () => {
  const base = {id:'test-1', recipient:'lan:sample:worker@device', channel:'dm-local', seq:10,
    local_channel:'dm-local', local_seq:10};
  const remoteChannel = 'dm-' + 'a'.repeat(40);
  const confirmed = delivery => 'Remote commit confirmed: ' + JSON.stringify({channel:remoteChannel, seq:1, delivery});
  assert.match(formatMessage({...base, detail:confirmed('stored'), delivery:'submitted'}), /远端已保存 · 等待领取/);
  for (const [delivery, label] of [['queued', '已入队'], ['submitted','已提交宿主'], ['unavailable','投递入口不可用']]) {
    const r = formatReceipt({...base, delivery, detail:confirmed(delivery)});
    assert.ok(r.includes('远端已保存 · ' + label));
    assert.ok(r.includes('本地频道  #dm-local  序号 10\n远端频道  #' + remoteChannel + '  序号 1'));
    assert.doesNotMatch(r, /已完成/);
  }
  const uncertain = formatReceipt({...base, delivery:'unknown'}, {as:'tester'});
  assert.match(uncertain, /本机已保存 · 远端保存未确认/);
  assert.match(uncertain, /检查  room read test-1 --as tester/);
  assert.doesNotMatch(uncertain, /远端已保存|重发|room dm/);
  const refused = formatReceipt({...base, delivery:'unavailable', detail:'Peer trust is inactive.'});
  assert.match(refused, /本机已保存 · 远端未保存/);
  assert.match(refused, /对端授权已失效/);
  const conflict = formatReceipt({id:'test-1', conflict:true, remote:true, existing:{recipient:base.recipient, stored:null}},
    {target:'other@device'});
  assert.match(conflict, /消息 ID 冲突/);
  assert.match(conflict, /请求目标  other@device/);
  assert.match(conflict, /已有记录的目标  lan:sample:worker@device/);
  assert.match(conflict, /检查  room read test-1/);
  const publicUnknown = formatReceipt({id:'public-id', channel:'build', seq:3, wake:'unknown', deliveries:[]});
  assert.match(publicUnknown, /room read build --peek --include-self --since 2/);
  const uncertainLocal = formatReceipt({id:'local-id', channel:'dm-' + 'b'.repeat(40), seq:2, delivery:'unknown'});
  assert.match(uncertainLocal, /频道  #dm-b{40}  序号 2/);
  const partial = formatReceipt({id:'public-id', channel:'build', seq:5, wake:'unavailable',
    deliveries:[{recipient:'a',delivery:'queued'}, {recipient:'b',delivery:'unavailable',detail:'reason\x1b[0m'}]});
  assert.match(partial, /部分投递失败/);
  assert.match(partial, /a  已入队\n  b  投递入口不可用 · reason\\u\{1b\}/);
});
