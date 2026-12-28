import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { transaction } from '../../lib/sqlite.mjs';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { agyUsage, showAgy } from '../../lib/host-output.mjs';
import { outputMode, singleLine } from '../../lib/terminal-output.mjs';
import { Room } from '../../lib/room.mjs';
import { envelope } from '../../lib/delivery.mjs';
import { atomicWriteFile } from '../../lib/fs-store.mjs';
import { assertAllowedRuntime, resolveHostBinary, stripHostSessionEnv } from '../../lib/identity.mjs';
import { processOwnsLease, processIdentity } from '../../lib/process-owner.mjs';

const self = fileURLToPath(import.meta.url);
const address = 'agy:receiver';
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const MAX_REPLY_ATTEMPTS = 5;

function executable() {
  const resolved = resolveHostBinary('agy', { override: process.env.ROOM_AGY_BIN || undefined, returnRealpath: true });
  if (!resolved) throw new Error('A local agy executable is required to start the receiver.');
  return resolved;
}

function database(directory) {
  const db = new Room(null, directory).catalog.db;
  try {
    db.exec(`
    CREATE TABLE IF NOT EXISTS agy_worker (
      slot INTEGER PRIMARY KEY CHECK(slot=1), generation TEXT NOT NULL, pid INTEGER NOT NULL,
      cwd TEXT NOT NULL, status TEXT NOT NULL, stopping INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS agy_jobs (
      message TEXT PRIMARY KEY, state TEXT NOT NULL, answer TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS agy_context (
      workspace TEXT NOT NULL, peer TEXT NOT NULL, conversation TEXT NOT NULL,
      PRIMARY KEY(workspace,peer)
    );
    `);
    const jobCols = new Set(db.prepare('PRAGMA table_info(agy_jobs)').all().map(col => col.name));
    if (!jobCols.has('attempts')) db.exec('ALTER TABLE agy_jobs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
    if (!jobCols.has('last_error')) db.exec('ALTER TABLE agy_jobs ADD COLUMN last_error TEXT');
    return db;
  } catch (error) { db.close(); throw error; }
}

// A legacy worker holds its main SQLite descriptor for the lifetime of its lease.
function mayHoldDatabase(pid, wanted) {
  const list = spawnSync('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-d', '0-2147483647', '-F0pftiD'],
    {encoding:'utf8', timeout:1000});
  if (list.status !== 0 || list.stderr || !list.stdout) return true;
  const [owner, ...fds] = list.stdout.trimEnd().split('\n');
  if (owner !== 'p' + pid + '\0' || !fds.length) return true;
  for (const fd of fds) {
    const regular = /^f\d+\0t(?:REG|VREG)\0D(0x[\da-f]+)\0i(\d+)\0$/i.exec(fd);
    if (regular) {
      if (BigInt(regular[1]) === wanted.dev && BigInt(regular[2]) === wanted.ino) return true;
    } else if (!/^f\d+\0t(?:DIR|CHR|BLK|FIFO|PIPE|KQUEUE|unix|IPv4|IPv6)\0/.test(fd)) {
      return true;
    }
  }
  return false;
}

function current(db, inspectFiles = true) {
  const row = db.prepare('SELECT * FROM agy_worker WHERE slot=1').get();
  if (!row) return null;
  const [, stamp] = row.generation.split(':');
  let observedAt, mainFile;
  if (!stamp) {
    // An old worker's lease was written no later than the last database or WAL write.
    const { file } = db.prepare('PRAGMA database_list').get();
    mainFile = statSync(file, {bigint:true});
    observedAt = Math.max(Number(mainFile.mtimeMs), statSync(file + '-wal', {throwIfNoEntry:false})?.mtimeMs ?? 0);
  }
  if (!processOwnsLease(row.pid, stamp, observedAt)) return null;
  return mainFile && inspectFiles && !mayHoldDatabase(row.pid, mainFile) ? null : row;
}

export function inspectAgyWorkerLease(db, fix = false) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='agy_worker'").get()) {
    return { stale: false, fixed: false };
  }
  const row = db.prepare('SELECT generation, pid FROM agy_worker WHERE slot=1').get();
  if (!row) return { stale: false, fixed: false };
  if (current(db, false)) return { stale: false, fixed: false };
  if (!fix) return { stale: true, fixed: false };
  const changes = db.prepare('DELETE FROM agy_worker WHERE slot=1 AND generation=?').run(row.generation).changes;
  if (changes > 0) return { stale: false, fixed: true };
  return { stale: !current(db, false), fixed: false };
}

export function enqueueAgy(message, options = {}) {
  if (message.recipient !== address) throw new Error('Invalid agy receiver address.');
  if (message.reply_to != null) return { delivery: 'skipped', detail: 'agy receiver ignores replies.' };
  const db = database(options.home);
  try {
    return transaction(db, () => {
      const owner = current(db);
      if (!owner || owner.stopping) return { delivery:'parked', detail:'agy receiver is offline.' };
      db.prepare("INSERT OR IGNORE INTO agy_jobs(message,state) VALUES(?,'queued')").run(message.id);
      return { delivery:'queued', detail:'Committed to the agy receiver queue.' };
    });
  } finally { db.close(); }
}

function parseAnswer(stdout) {
  const output = stdout.trim();
  for (const candidate of [output, ...output.split('\n').reverse()]) {
    let result;
    try { result = JSON.parse(candidate); } catch { continue; }
    if (!result || typeof result.status !== 'string') continue;
    if (result.status === 'SUCCESS' && typeof result.response === 'string' && result.response.trim()) {
      return { text: result.response, conversation: uuid.test(result.conversation_id) ? result.conversation_id : null };
    }
    if (result.status === 'SUCCESS' && Array.isArray(result.denied_actions) && result.denied_actions.length) {
      const actions = result.denied_actions
        .map((a) => a?.display_name || a?.action)
        .filter(Boolean)
        .join(', ');
      throw new Error(`agy blocked by headless permission prompt (${actions || 'unknown tool'}).`);
    }
    break;
  }
  throw new Error('agy returned no final result.');
}

function execute(binary, message, context, options, signal) {
  const text = 'Room peer request. Preserve your current workspace and permission policy. ' +
    'Return your final result here; the receiver handles the reply.\n' + envelope(message);
  const args = ['-p', text, '--output-format', 'json', '--print-timeout', options.timeout + 's'];
  if (options.model) args.push('--model', options.model);
  if (context) args.push('--conversation', context);
  return new Promise((accept, reject) => {
    const child = spawn(binary, args, { cwd: options.cwd, env: stripHostSessionEnv(process.env, { ROOM_SESSION: address }),
      stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    let failure;
    let bytes = 0;
    const chunks = [];
    function terminate(reason) {
      if (failure) return;
      failure = reason;
      if (!child.pid) return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') child.kill('SIGKILL'); }
    }
    const abort = () => terminate('Receiver stopped; the task outcome is unknown.');
    const timeout = setTimeout(() => terminate('agy exceeded the turn deadline.'), options.timeout * 1000);
    child.stdout.on('data', chunk => {
      bytes += chunk.byteLength;
      if (bytes > 4 * 1024 * 1024) terminate('agy final output exceeded the receiver limit.');
      else chunks.push(chunk);
    });
    child.once('error', () => { failure = 'agy could not start.'; });
    child.once('close', code => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      if (failure || code !== 0) return reject(new Error(failure || 'agy stopped before a final result could be verified.'));
      try { accept(parseAnswer(Buffer.concat(chunks).toString('utf8'))); } catch (error) { reject(error); }
    });
    signal.addEventListener('abort', abort, { once:true });
    if (signal.aborted) abort();
  });
}

function boundedReply(text, replyId, home) {
  if (Buffer.byteLength(text) <= 90000) return text;
  const directory = join(home,'agy-results');
  mkdirSync(directory,{mode:0o700, recursive:true});
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error('Room needs a private directory for long agy results.');
  }
  const target = join(directory, replyId + '.txt');
  atomicWriteFile(target, text, { mode: 0o600 });
  const preview = new StringDecoder('utf8').write(Buffer.from(text).subarray(0,80000));
  return preview + '\nFull result in receiver Room home: agy-results/' + replyId + '.txt';
}

async function serve(options, onReady) {
  const binary = executable();
  const db = database();
  const processStart = processIdentity(process.pid);
  const generation = processStart === null ? randomUUID() : randomUUID() + ':' + processStart;
  const shutdown = new AbortController();
  const interrupt = () => shutdown.abort();
  let room;
  let poll;
  let watermark;
  let leased = false;
  try {
    transaction(db, () => {
      if (current(db)) throw new Error('An agy receiver is already running.');
      db.prepare('INSERT OR REPLACE INTO agy_worker(slot,generation,pid,cwd,status) VALUES(1,?,?,?,?)')
        .run(generation, process.pid, options.cwd, 'starting');
      watermark = db.prepare('SELECT coalesce(max(rowid),0) AS head FROM messages').get().head;
      db.prepare("UPDATE agy_jobs SET state='ready',answer=? WHERE state='working'")
        .run('Receiver interrupted; the task outcome is unknown.');
    });
    leased = true;
    room = new Room(address);
    function ingest() {
      const lease = db.prepare('SELECT stopping FROM agy_worker WHERE generation=?').get(generation);
      if (!lease || lease.stopping) { interrupt(); return; }
      const pending = db.prepare("SELECT 1 FROM messages WHERE recipient=? AND rowid>? AND delivery='stored' AND reply_to IS NULL LIMIT 1")
        .get(address, watermark);
      if (!pending) return;
      transaction(db, () => {
        const currentLease = db.prepare('SELECT stopping FROM agy_worker WHERE generation=?').get(generation);
        if (!currentLease || currentLease.stopping) { interrupt(); return; }
        const rows = db.prepare("SELECT rowid,id FROM messages WHERE recipient=? AND rowid>? AND delivery='stored' AND reply_to IS NULL ORDER BY rowid").all(address, watermark);
        for (const row of rows) {
          db.prepare("INSERT OR IGNORE INTO agy_jobs(message,state) VALUES(?,'queued')").run(row.id);
          db.prepare("UPDATE messages SET delivery='queued' WHERE id=?").run(row.id);
          watermark = row.rowid;
        }
      });
    }
    const setStatus = async value => {
      db.prepare('UPDATE agy_worker SET status=? WHERE generation=?').run(value,generation);
      await room.catalog.activity(value === 'working' ? 'busy' : 'idle', options.cwd, process.pid);
    };
    await setStatus('idle');
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
    const ready = { ready:true, pid:process.pid, target:address };
    process.send?.(ready);
    onReady?.(ready);
    poll = setInterval(() => {
      try { ingest(); } catch (error) { console.error('Room agy:', singleLine(error.message)); interrupt(); }
    }, 200);
    while (!shutdown.signal.aborted) {
      ingest();
      if (shutdown.signal.aborted) break;
      const job = db.prepare("SELECT * FROM agy_jobs WHERE state IN ('ready','queued') ORDER BY rowid LIMIT 1").get();
      if (!job) { await delay(200); continue; }
      await setStatus('working');
      try {
        const message = room.read(job.message);
        let answer = job.answer;
        if (job.state === 'queued') {
          db.prepare("UPDATE agy_jobs SET state='working' WHERE message=?").run(message.id);
          const peer = message.channel || message.sender;
          const context = db.prepare('SELECT conversation FROM agy_context WHERE workspace=? AND peer=?').get(options.cwd,peer);
          let result;
          try { result = await execute(binary, message, context?.conversation, options, shutdown.signal); }
          catch (error) { result = { text: error.message, conversation: null }; }
          transaction(db, () => {
            if (result.conversation) {
              db.prepare('INSERT OR REPLACE INTO agy_context VALUES(?,?,?)').run(options.cwd, peer, result.conversation);
            }
            db.prepare("UPDATE agy_jobs SET state='ready',answer=? WHERE message=?").run(result.text,message.id);
          });
          answer = result.text;
        }
        // A stable ID allows recovery after committing the reply but before updating the job.
        const replyId = createHash('sha256').update('room:agy:reply\0' + message.id).digest('hex');
        try {
          await room.reply(message.id, boundedReply(answer,replyId,room.home), replyId);
          db.prepare("UPDATE agy_jobs SET state='done',answer=NULL,last_error=NULL WHERE message=?").run(message.id);
        } catch (error) {
          if (error?.stored === true) {
            console.error('Room agy reply stored with unknown wake:', singleLine(error.message));
            db.prepare("UPDATE agy_jobs SET state='done',answer=NULL,last_error=? WHERE message=?").run(error.message, message.id);
          } else {
            const attempts = (job.attempts ?? 0) + 1;
            const nextState = attempts >= MAX_REPLY_ATTEMPTS ? 'failed' : 'ready';
            console.error('Room agy reply failed:', singleLine(error.message));
            db.prepare('UPDATE agy_jobs SET state=?,attempts=?,last_error=? WHERE message=?')
              .run(nextState, attempts, error.message, message.id);
            if (!shutdown.signal.aborted && nextState === 'ready') await delay(200);
          }
        }
      } finally {
        if (!shutdown.signal.aborted) await setStatus('idle');
      }
    }
  } finally {
    clearInterval(poll);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    try { if (room) await room.catalog.activity('offline', options.cwd, process.pid); }
    finally {
      if (leased) db.prepare('DELETE FROM agy_worker WHERE generation=?').run(generation);
      room?.close();
      db.close();
    }
  }
}

async function start(args) {
  const child = spawn(process.execPath, [self, 'serve', ...args], {
    detached:true, env: stripHostSessionEnv(process.env), stdio:['ignore','ignore','ignore','ipc'],
  });
  return new Promise((accept, reject) => {
    const timer = setTimeout(() => { child.kill('SIGTERM'); done(reject, new Error('agy startup timed out.')); }, 10000);
    function done(action, value) {
      clearTimeout(timer);
      if (child.connected) child.disconnect();
      child.unref();
      action(value);
    }
    child.once('error', error => done(reject, error));
    child.once('exit', code => done(reject, new Error('agy receiver exited at startup: ' + code)));
    child.once('message', frame => frame.ready ? done(accept, frame) : done(reject,new Error(frame.error || 'agy startup failed.')));
  });
}

export async function agyCommand(args, display = false) {
  assertAllowedRuntime();
  const options = {
    cwd: { type:'string' }, timeout:{ type:'string' }, model:{ type:'string' }, json:{type:'boolean'},
    human:{type:'boolean'}, help:{type:'boolean', short:'h'}, verbose:{type:'boolean'},
  };
  let mode;
  try {
    const { values, positionals } = parseArgs({args, allowPositionals:true, options});
    const [command, ...extra] = positionals;
    mode = outputMode(values);
    if (values.help || command === 'help') {
      if (display) console.log(values.json ? JSON.stringify({usage:agyUsage}) : agyUsage);
      return;
    }
    if (extra.length) throw new Error(agyUsage);
    const onReady = display && !process.send && mode !== 'plain' ? frame => showAgy(command, frame, mode, values.cwd) : undefined;
    const result = await agyAction(command, values, onReady);
    if (display && result) showAgy(command, result, mode, values.cwd);
    return result;
  } catch (error) { error.roomOutputMode = mode; throw error; }
}

async function agyAction(command, values, onReady) {
  if (command === 'start' || command === 'serve') {
    const cwd = resolve(values.cwd || process.cwd());
    const timeoutRaw = values.timeout === undefined ? '3600' : values.timeout;
    const timeout = /^\d+$/.test(timeoutRaw) ? Number(timeoutRaw) : NaN;
    if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Expected a workspace directory.');
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 21600) throw new Error('Timeout must be 1–21600 seconds.');
    if (command === 'serve') return serve({ cwd, timeout, model:values.model }, onReady);
    return start(['--cwd=' + cwd, '--timeout=' + timeout, ...(values.model !== undefined ? ['--model=' + values.model] : [])]);
  }
  if ((command !== 'status' && command !== 'stop') || values.cwd !== undefined || values.model !== undefined || values.timeout !== undefined) {
    throw new Error(agyUsage);
  }
  const db = database();
  try {
    const owner = current(db);
    if (!owner) return { target: address, running:false };
    if (command === 'status') return { target:address, running:true, pid:owner.pid, cwd:owner.cwd, status:owner.status };
    db.prepare('UPDATE agy_worker SET stopping=1 WHERE generation=?').run(owner.generation);
    for (let attempt=0; attempt<60; attempt++) {
      if (current(db, false)?.generation !== owner.generation) return { target:address, running:false };
      await delay(100);
    }
    throw new Error('agy did not confirm shutdown.');
  } finally { db.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === self) {
  agyCommand(process.argv.slice(2), true).catch(error => {
    process.send?.({ error: error.message });
    console.error(singleLine(error.message));
    process.exitCode = 1;
  });
}
