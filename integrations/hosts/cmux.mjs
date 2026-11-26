import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { constants, accessSync, realpathSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join } from 'node:path';
import { DatabaseSync } from '../../lib/sqlite.mjs';
import { Room } from '../../lib/room.mjs';
import { assertAllowedExecutable, currentSession } from '../../lib/identity.mjs';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function bindings() {
  const home = process.env.ROOM_HOME || join(homedir(), '.room');
  new Room(null,home).close();
  const db = new DatabaseSync(join(home,'room.sqlite'));
  db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS cmux_bindings(surface TEXT PRIMARY KEY, address TEXT NOT NULL);' +
    'CREATE TABLE IF NOT EXISTS cmux_refs(surface TEXT PRIMARY KEY, workspace TEXT NOT NULL, ref TEXT NOT NULL)');
  return db;
}

function identify(workspace, target) {
  if (!uuid.test(workspace)) return null;
  const candidates = process.env.ROOM_CMUX_BIN ? [process.env.ROOM_CMUX_BIN] :
    (process.env.PATH || '').split(delimiter).filter(isAbsolute).map(dir => join(dir,'cmux'));
  for (const path of candidates) {
    if (!isAbsolute(path) || basename(path) !== 'cmux') continue;
    try { accessSync(path,constants.X_OK); } catch { continue; }
    assertAllowedExecutable(realpathSync(path));
    try {
      const output = execFileSync(path, ['--json','--id-format','both','identify','--workspace',workspace,'--surface',target],
        { encoding:'utf8', timeout:2000, maxBuffer:128*1024, stdio:['ignore','pipe','ignore'] });
      const { caller } = JSON.parse(output);
      if (caller?.workspace_id?.toLowerCase()===workspace && uuid.test(caller.surface_id || '') &&
          /^surface:\d+$/.test(caller.surface_ref)) return { id:caller.surface_id.toLowerCase(), ref:caller.surface_ref };
    } catch { /* UUID addressing stays usable when topology is unavailable. */ }
    break;
  }
  return null;
}

export function resolveCmuxTarget(value) {
  if (!value.startsWith('surface:')) return null;
  const db = bindings();
  try {
    let id = value.slice(8).toLowerCase();
    if (/^\d+$/.test(id)) {
      const matches = db.prepare('SELECT * FROM cmux_refs WHERE ref=?').all(value).filter(
        row => identify(row.workspace,value)?.id===row.surface);
      if (matches.length!==1) return null;
      id = matches[0].surface;
    }
    return db.prepare('SELECT address FROM cmux_bindings WHERE surface=?').get(id)?.address || null;
  } finally { db.close(); }
}

export function cmuxCommand(args) {
  const command = args[0];
  if (args.length !== 1 || !['join','leave','list'].includes(command)) throw new Error('room cmux join|leave|list');
  const db = bindings();
  try {
    if (command === 'list') return db.prepare(
      'SELECT b.surface,b.address,r.ref FROM cmux_bindings b LEFT JOIN cmux_refs r USING(surface) ORDER BY b.surface'
    ).all();
    const surface = (process.env.CMUX_SURFACE_ID || '').toLowerCase();
    if (!uuid.test(surface)) throw new Error('Register a Room session from inside its cmux surface.');
    const room = new Room(currentSession());
    try {
      const address = room.session;
      if (address.startsWith('cmux:') || address.startsWith('surface:')) throw new Error('A cmux binding requires the underlying agent identity.');
      const workspace = (process.env.CMUX_WORKSPACE_ID || '').toLowerCase();
      let ref = null;
      const topology = command === 'join' ? identify(workspace,surface) : null;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (command === 'join') {
          if (topology?.id===surface) {
            ref=topology.ref;
            db.prepare('INSERT OR REPLACE INTO cmux_refs VALUES(?,?,?)').run(surface,workspace,ref);
          } else db.prepare('DELETE FROM cmux_refs WHERE surface=?').run(surface);
          db.prepare('INSERT OR REPLACE INTO cmux_bindings VALUES(?,?)').run(surface,address);
        } else if (db.prepare('DELETE FROM cmux_bindings WHERE surface=? AND address=?').run(surface,address).changes) {
          db.prepare('DELETE FROM cmux_refs WHERE surface=?').run(surface);
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return { surface:'surface:'+surface, ref, address, joined:command==='join' };
    } finally { room.close(); }
  } finally { db.close(); }
}
