import { outputMode } from '../../lib/terminal-output.mjs';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { transaction } from '../../lib/sqlite.mjs';
import { Room } from '../../lib/room.mjs';
import { currentSession, ownedAddress, resolveHostBinary } from '../../lib/identity.mjs';
import { cmuxUsage, showCmux } from '../../lib/host-output.mjs';

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function bindings() {
  const db = new Room(null).catalog.db;
  try {
    db.exec('CREATE TABLE IF NOT EXISTS cmux_bindings(surface TEXT PRIMARY KEY, address TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS cmux_refs(surface TEXT PRIMARY KEY, workspace TEXT NOT NULL, ref TEXT NOT NULL)');
    return db;
  } catch (error) { db.close(); throw error; }
}

function identify(workspace, target) {
  if (!uuid.test(workspace)) return null;
  const path = resolveHostBinary('cmux', { override: process.env.ROOM_CMUX_BIN || undefined });
  if (!path) return null;
  try {
    const output = execFileSync(path, ['--json','--id-format','both','identify','--workspace',workspace,'--surface',target],
      { encoding:'utf8', timeout:2000, maxBuffer:128*1024, stdio:['ignore','pipe','ignore'] });
    const { caller } = JSON.parse(output);
    if (caller?.workspace_id?.toLowerCase()===workspace && uuid.test(caller.surface_id || '') &&
        /^surface:\d+$/.test(caller.surface_ref)) return { id:caller.surface_id.toLowerCase(), ref:caller.surface_ref };
  } catch { /* UUID addressing stays usable when topology is unavailable. */ }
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

export function cmuxCommand(args, display = false) {
  const {values, positionals} = parseArgs({args, allowPositionals:true, options:{
    help:{type:'boolean', short:'h'}, json:{type:'boolean'}, human:{type:'boolean'}, verbose:{type:'boolean'},
  }});
  const mode = outputMode(values);
  try {
    if (values.help || positionals[0] === 'help') {
      if (display) console.log(values.json ? JSON.stringify({usage:cmuxUsage}) : cmuxUsage);
      return;
    }
    const [command] = positionals;
    if (positionals.length !== 1 || !['join','leave','list'].includes(command)) throw new Error(cmuxUsage);
    const result = cmuxAction(command);
    if (display) showCmux(command, result, mode);
    return result;
  } catch (error) { error.roomOutputMode = mode; throw error; }
}

function cmuxAction(command) {
  const db = bindings();
  try {
    if (command === 'list') return db.prepare(
      'SELECT b.surface,b.address,r.ref FROM cmux_bindings b LEFT JOIN cmux_refs r USING(surface) ORDER BY b.surface'
    ).all();
    const surface = (process.env.CMUX_SURFACE_ID || '').toLowerCase();
    if (!uuid.test(surface)) throw new Error('Register a Room session from inside its cmux surface.');
    const rawSession = currentSession();
    if (rawSession && /^(?:cmux|surface):/i.test(rawSession)) {
      throw new Error('A cmux binding requires the underlying agent identity.');
    }
    const address = rawSession ? ownedAddress(rawSession) : null;
    if (!address) throw new Error('Set ROOM_SESSION=host:session-id in this agent session.');
    const room = command === 'join' ? new Room(address) : null;
    try {
      const resolvedAddress = room ? room.session : address;
      const workspace = (process.env.CMUX_WORKSPACE_ID || '').toLowerCase();
      let ref = null;
      const topology = command === 'join' ? identify(workspace,surface) : null;
      transaction(db, () => {
        if (command === 'join') {
          if (topology?.id===surface) {
            ref=topology.ref;
            db.prepare('INSERT OR REPLACE INTO cmux_refs VALUES(?,?,?)').run(surface,workspace,ref);
          } else db.prepare('DELETE FROM cmux_refs WHERE surface=?').run(surface);
          db.prepare('INSERT OR REPLACE INTO cmux_bindings VALUES(?,?)').run(surface,resolvedAddress);
        } else if (db.prepare('DELETE FROM cmux_bindings WHERE surface=? AND address=?').run(surface,resolvedAddress).changes) {
          db.prepare('DELETE FROM cmux_refs WHERE surface=?').run(surface);
        }
      });
      return { surface:'surface:'+surface, ref, address:resolvedAddress, joined:command==='join' };
    } finally { room?.close(); }
  } finally { db.close(); }
}
