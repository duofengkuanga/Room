// The standalone executable embeds Bun; source installs use Node's built-in SQLite.
const sqlite = process.versions.bun ? await import('bun:sqlite') : await import('node:sqlite');
export const DatabaseSync = process.versions.bun
  ? class extends sqlite.Database {
      constructor(path) {
        super(path, { strict: true, create: true });
      }
    }
  : sqlite.DatabaseSync;

export function openReadOnlyDatabase(path) {
  if (process.versions.bun) {
    // Bun's { readonly: true } returns SQLITE_CANTOPEN on WAL databases when -shm is absent.
    // Open with create:false + PRAGMA query_only=ON so WAL pages are readable without writes.
    try {
      const db = new sqlite.Database(path, { create: false, strict: true });
      db.exec('PRAGMA query_only = ON');
      return db;
    } catch {
      return new sqlite.Database(path, { readonly: true, strict: true });
    }
  }
  return new sqlite.DatabaseSync(path, { readOnly: true });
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
    db.exec('ROLLBACK');
    rolledBack = true;
    throw error;
  } finally {
    finish?.(rolledBack);
  }
}
