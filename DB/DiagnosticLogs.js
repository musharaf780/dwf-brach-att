import SQLite from 'react-native-sqlite-storage';

// Kept in its own database file, so a problem here can never lock, corrupt or
// slow down the attendance databases.
let db = null;

const COLUMNS = [
  'event_id',
  'session_id',
  'type',
  'timestamp',
  'user_id',
  'user_name',
  'build_number',
  'free_storage_bytes',
  'total_storage_bytes',
  'app_state',
  'screen',
  'data',
];

const ALL_COLUMNS = ['id', ...COLUMNS, 'sync_to_server'].join(', ');

// Always resolves: null means the query failed.
const run = (sql, params = []) =>
  new Promise(resolve => {
    try {
      if (!db) return resolve(null);
      let output = null;
      db.transaction(
        tx =>
          tx.executeSql(sql, params, (_, result) => {
            output = result;
          }),
        () => resolve(null),
        () => resolve(output),
      );
    } catch (e) {
      resolve(null);
    }
  });

const toArray = result => {
  const rows = [];
  for (let i = 0; i < (result?.rows?.length || 0); i++) {
    rows.push(result.rows.item(i));
  }
  return rows;
};

export const initDiagnosticLogsDB = async () => {
  try {
    db = SQLite.openDatabase(
      { name: 'diagnosticLogs.db', location: 'default' },
      () => {},
      () => {
        db = null;
      },
    );
  } catch (e) {
    db = null;
  }
  await run(
    `CREATE TABLE IF NOT EXISTS diagnostic_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      user_id INTEGER,
      user_name TEXT,
      build_number TEXT,
      free_storage_bytes INTEGER,
      total_storage_bytes INTEGER,
      app_state TEXT,
      screen TEXT,
      data TEXT,
      sync_to_server INTEGER NOT NULL DEFAULT 0
    );`,
  );
  await run(
    'CREATE INDEX IF NOT EXISTS idx_diagnostic_sync ON diagnostic_logs (sync_to_server, id);',
  );
};

// event_id is unique, so writing the same batch twice cannot create duplicates.
export const insertDiagnosticLogs = logs =>
  new Promise(resolve => {
    try {
      if (!db) return resolve(false);
      const sql = `INSERT OR IGNORE INTO diagnostic_logs (${COLUMNS.join(
        ', ',
      )}) VALUES (${COLUMNS.map(() => '?').join(', ')});`;
      db.transaction(
        tx => {
          logs.forEach(log =>
            tx.executeSql(
              sql,
              COLUMNS.map(c => log[c] ?? null),
            ),
          );
        },
        () => resolve(false),
        () => resolve(true),
      );
    } catch (e) {
      resolve(false);
    }
  });

export const getLastDiagnosticLog = async () =>
  toArray(
    await run('SELECT * FROM diagnostic_logs ORDER BY id DESC LIMIT 1;'),
  )[0] || null;

// Every row, oldest first, with "data" as an object instead of JSON text.
export const getAllDiagnosticLogs = async () =>
  toArray(
    await run(`SELECT ${ALL_COLUMNS} FROM diagnostic_logs ORDER BY id;`),
  ).map(row => {
    let data = row.data;
    try {
      data = JSON.parse(row.data);
    } catch (e) {}
    return { ...row, data, sync_to_server: row.sync_to_server === 1 };
  });

export const pruneDiagnosticLogs = maxRows =>
  run(
    `DELETE FROM diagnostic_logs WHERE id <=
      (SELECT id FROM diagnostic_logs ORDER BY id DESC LIMIT 1 OFFSET ?);`,
    [maxRows],
  );

// Resolves true when every row was deleted.
export const clearDiagnosticLogs = async () =>
  (await run('DELETE FROM diagnostic_logs;')) !== null;

// For the upload API: read a batch, send it, then mark exactly those ids.
export const getUnsyncedDiagnosticLogs = async (limit = 100, afterId = 0) =>
  toArray(
    await run(
      `SELECT ${ALL_COLUMNS} FROM diagnostic_logs WHERE sync_to_server = 0 AND id > ? ORDER BY id LIMIT ?;`,
      [afterId, limit],
    ),
  ).map(row => ({ ...row, sync_to_server: row.sync_to_server === 1 }));

export const markDiagnosticLogsSynced = async ids => {
  if (!ids?.length) return true;
  const result = await run(
    `UPDATE diagnostic_logs SET sync_to_server = 1 WHERE id IN (${ids
      .map(() => '?')
      .join(',')});`,
    ids,
  );
  return result !== null;
};
