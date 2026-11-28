/** Runs inside the compatible API image, with all mounted writers stopped.
 * The transaction ID is journaled before the swap, so recovery cannot rotate
 * twice. Leave historical receipts, file intents and backup payloads intact. */
export function rotateRestoredGeneration(db, generation) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(generation ?? '')) throw new Error('invalid_restore_generation');
  return db.transaction(() => {
    const epoch = db.prepare("SELECT value FROM app_state WHERE key='records-epoch'");
    if (epoch.get()?.value !== generation) {
      db.prepare("INSERT INTO app_state(key,value) VALUES('records-epoch',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(generation);
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='resource_command_scopes'").get()) {
        db.prepare('DELETE FROM resource_command_scopes').run();
      }
    }
    return epoch.get().value;
  }).immediate();
}
