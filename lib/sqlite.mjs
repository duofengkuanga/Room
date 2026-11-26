// The standalone executable embeds Bun; source installs use Node's built-in SQLite.
const sqlite = process.versions.bun ? await import('bun:sqlite') : await import('node:sqlite');
export const DatabaseSync = process.versions.bun
  ? class extends sqlite.Database {
      constructor(path) {
        super(path, { strict: true, create: true });
      }
    }
  : sqlite.DatabaseSync;
