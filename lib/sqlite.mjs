// The standalone executable embeds Bun; source installs use Node's built-in SQLite.
const sqlite = process.versions.bun ? await import('bun:sqlite') : await import('node:sqlite');
function assertNotReadOnlyOption(options) {
  if (options && (options.readonly || options.readOnly)) {
    throw new Error('Use openReadOnlyDatabase(path) for read-only SQLite access so Bun WAL databases stay readable.');
  }
}
export const DatabaseSync = process.versions.bun
  ? class extends sqlite.Database {
      constructor(path, options) {
        assertNotReadOnlyOption(options);
        super(path, { strict: true, create: true, ...options });
      }
    }
  : class extends sqlite.DatabaseSync {
      constructor(path, options) {
        assertNotReadOnlyOption(options);
        if (options === undefined) super(path);
        else super(path, options);
      }
    };

export function openReadOnlyDatabase(path) {
  if (process.versions.bun) {
    // Bun's { readonly: true } returns SQLITE_CANTOPEN on WAL databases when -shm is absent.
    // Open with create:false + PRAGMA query_only=ON so WAL pages are readable without writes.
    let db;
    try {
      db = new sqlite.Database(path, { create: false, strict: true });
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('PRAGMA query_only = ON');
      return db;
    } catch {
      try { db?.close(); } catch {}
      const ro = new sqlite.Database(path, { readonly: true, strict: true });
      try { ro.exec('PRAGMA busy_timeout = 5000'); } catch {}
      return ro;
    }
  }
  const db = new sqlite.DatabaseSync(path, { readOnly: true });
  try { db.exec('PRAGMA busy_timeout = 5000'); } catch {}
  return db;
}

// The optional commit hook keeps a limited LAN grant locked until SQLite settles.
export function transaction(db, fn, beforeCommit) {
  let finish, rolledBack = false;
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    finish = beforeCommit?.();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    rolledBack = true;
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  } finally {
    finish?.(rolledBack);
  }
}
