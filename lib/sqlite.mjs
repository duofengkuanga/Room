// The standalone executable embeds Bun; source installs use Node's built-in SQLite.
const sqlite = process.versions.bun ? await import('bun:sqlite') : await import('node:sqlite');
export const DatabaseSync = process.versions.bun
  ? class extends sqlite.Database {
      constructor(path) {
        super(path, { strict: true, create: true });
      }
    }
  : sqlite.DatabaseSync;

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
