import type Database from 'better-sqlite3';

/** The main migration transaction owns this change; a later watermark does not prove this feature was installed. */
export function migrateFileUploadSessions(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS file_upload_sessions (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      file_id TEXT NOT NULL UNIQUE,
      epoch TEXT NOT NULL,
      name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL CHECK(size_bytes > 0),
      fingerprint TEXT NOT NULL,
      byte_offset INTEGER NOT NULL DEFAULT 0 CHECK(byte_offset BETWEEN 0 AND size_bytes),
      expires_at INTEGER NOT NULL,
      finalized INTEGER NOT NULL DEFAULT 0 CHECK(finalized IN (0,1) AND (finalized=0 OR byte_offset=size_bytes)),
      staging_cleaned INTEGER NOT NULL DEFAULT 0 CHECK(staging_cleaned IN (0,1)),
      PRIMARY KEY(owner_id,id)
    );
    CREATE INDEX IF NOT EXISTS file_upload_owner_expiry ON file_upload_sessions(owner_id,expires_at DESC);
    CREATE INDEX IF NOT EXISTS file_upload_expiry ON file_upload_sessions(expires_at) WHERE staging_cleaned=0;
    CREATE INDEX IF NOT EXISTS file_upload_open ON file_upload_sessions(expires_at,epoch,owner_id) WHERE finalized=0;
  `);
  db.prepare('INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES(40,?)').run(new Date().toISOString());
}
