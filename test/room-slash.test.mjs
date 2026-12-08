import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runRoomSlash, sendDirect } from '../integrations/slash.mjs';
import { Room } from '../lib/room.mjs';

test('the slash menu discovers live peers, and explicit sends and replies retain their address and body', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'room-slash-'));
  const caller = new Room('example:caller', dir);
  const peer = new Room('hermes:code reviewer', dir);
  try {
    const grokAddress = 'grok:aaaaaaaa-1111-2222-3333-444444444444';
    t.mock.method(caller.catalog, 'discoverCodex', () => []);
    t.mock.method(caller.catalog, 'discoverGrok', async () => {
      caller.catalog.db.prepare('INSERT OR IGNORE INTO peers(address) VALUES(?)').run(grokAddress);
      return [grokAddress];
    });
    await sendDirect(caller, grokAddress, 'quiet first contact', 'grok-job', {noWake:true});
    assert.ok(caller.peers().includes(grokAddress));
    const menu = await runRoomSlash(caller, '');
    assert.ok(menu.text.includes(caller.session) && menu.text.includes(peer.session) && menu.text.includes(grokAddress));
    assert.ok(menu.text.includes('/room dm'));
    await assert.rejects(runRoomSlash(caller, 'dmm example:code wrong'), /\/room dm/);
    await assert.rejects(runRoomSlash(caller, 'dm'), /\/room dm/);
    await assert.rejects(runRoomSlash(caller, 'dm "example:code reviewer missing closing quote'), /\/room dm/);
    assert.deepEqual(peer.inbox(), []);

    const body = '请保留字面量 $(date)\n以及末尾空格和换行。  \n';
    await runRoomSlash(caller, 'dm "hermes:code reviewer" ' + body);
    const [request] = peer.inbox();
    assert.equal(request.body, body);
    assert.equal((await runRoomSlash(caller, 'who  ')).text, (await runRoomSlash(caller, 'who')).text);
    assert.equal((await runRoomSlash(peer, 'inbox')).text,
      request.id + ' · ' + caller.session + '\n> 请保留字面量 $(date)\n> 以及末尾空格和换行。  \n>');
    await runRoomSlash(peer, 'reply ' + request.id + ' 收到');
    const [answer] = caller.inbox();
    assert.equal(answer.sender, peer.session);
    assert.equal(answer.reply_to, request.id);
    assert.equal(answer.body, '收到');

    await peer.catalog.activity('idle', join(dir, 'project-a'), process.pid);
    await runRoomSlash(caller, 'dm hermes.project-a 再审一次');
    assert.equal(peer.inbox().at(-1).body, '再审一次');
  } finally {
    caller.close();
    peer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('natural-language input produces a Room user prompt without sending to a peer', async () => {
  for (const [args, text] of [['帮我找 Pi 审查 diff', '帮我找 Pi 审查 diff'], ['ask list my peers', 'list my peers']]) {
    const result = await runRoomSlash(null, args);
    assert.ok(result.prompt.includes('Room') && result.prompt.endsWith(text));
  }
  await assert.rejects(runRoomSlash(null, 'ask'), /\/room ask/);
});
