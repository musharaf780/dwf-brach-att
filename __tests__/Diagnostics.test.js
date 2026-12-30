// Runs the real diagnostics code on a real SQLite engine (needs Node 22+).
const mockState = {};
jest.mock('react-native-sqlite-storage', () => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  return {
    openDatabase: () => {
      if (mockState.mode === 'throws') throw new Error('disk full');
      mockState.db = mockState.db || new DatabaseSync(':memory:');
      return {
        transaction(fn, onError, onSuccess) {
          if (mockState.mode === 'hangs') return;
          setTimeout(() => {
            const db = mockState.db;
            try {
              if (mockState.mode === 'fails') throw new Error('disk I/O error');
              db.exec('BEGIN');
              fn({
                executeSql: (sql, params = [], done) => {
                  const st = db.prepare(sql);
                  const rows = /^\s*select/i.test(sql) ? st.all(...params) : [];
                  if (!/^\s*select/i.test(sql)) st.run(...params);
                  done?.(null, {
                    rows: { length: rows.length, item: i => ({ ...rows[i] }) },
                  });
                },
              });
              db.exec('COMMIT');
            } catch (e) {
              if (db.isTransaction) db.exec('ROLLBACK');
              return onError(e);
            }
            onSuccess();
          }, 1);
        },
      };
    },
  };
});
jest.mock('react-native-device-info', () => ({
  getBuildNumber: () => '32',
  getFreeDiskStorage: async () => 5e9,
  getTotalDiskCapacity: async () => 64e9,
}));
jest.mock('@react-native-community/netinfo', () => ({
  addEventListener: fn => {
    mockState.net = fn;
  },
}));

const URL = require('../Constants/ApiConstants').default.BaseUrl;
const wait = ms => jest.advanceTimersByTimeAsync(ms);
const rows = type =>
  mockState.db
    .prepare('SELECT * FROM diagnostic_logs ORDER BY id')
    .all()
    .filter(r => !type || r.type === type)
    .map(r => ({ ...r, data: JSON.parse(r.data) }));

let appState;
let crashed;
let AppState;
const launch = async (
  server = async () => ({ status: 200 }),
  firstScreen = 'DashboardScreen',
) => {
  jest.resetModules();
  AppState = require('react-native').AppState;
  AppState.currentState = 'active';
  const listeners = [];
  jest.spyOn(AppState, 'addEventListener').mockImplementation((name, fn) => {
    if (name === 'change') listeners.push(fn);
    return { remove() {} };
  });
  appState = s => {
    AppState.currentState = s;
    listeners.forEach(fn => fn(s));
  };
  crashed = jest.fn();
  let handler = crashed;
  global.ErrorUtils = {
    getGlobalHandler: () => handler,
    setGlobalHandler: fn => (handler = fn),
  };
  global.fetch = server;
  const D = require('../Diagnostics');
  D.installDiagnostics();
  D.setDiagnosticScreen(firstScreen);
  await wait(100);
  return D;
};

beforeEach(() => {
  jest.useFakeTimers();
  mockState.db = null;
  mockState.mode = 'ok';
});
afterEach(() => {
  jest.useRealTimers();
  global.__DEV__ = true;
});

test('stores type, time, user, version, storage and sync_to_server = 0', async () => {
  const D = await launch();
  D.setDiagnosticUserProvider(() => ({ id: 9, name: 'Dammam' }));
  mockState.net({ isConnected: true, type: 'wifi' });
  D.logEvent('CAPTURE_STARTED', { employee_id: 7 });
  await wait(50);
  expect(rows('CAPTURE_STARTED')[0]).toMatchObject({
    user_id: 9,
    user_name: null,
    screen: null,
    build_number: null,
    free_storage_bytes: 5e9,
    app_state: null,
    sync_to_server: 0,
    data: { employee_id: 7 },
  });
});

test('never stores passwords, tokens or photos', async () => {
  const D = await launch(async () => ({
    status: 200,
    json: async () => ({ access_token: 'SECRET1', user_id: 5, error: 'e' }),
  }));
  const res = await fetch(`${URL}/oauth2/token?password=SECRET2&x=1`);
  expect(await res.json()).toEqual({
    access_token: 'SECRET1',
    user_id: 5,
    error: 'e',
  });
  D.logEvent('X', { attachment: { datas: 'SECRET3' }, big: 'a'.repeat(1e6) });
  await wait(50);
  expect(rows('API_ERROR').at(-1).data.body.user_id).toBe(5);
  expect(JSON.stringify(rows())).not.toContain('SECRET');
  expect(rows('X')[0].data.big.length).toBeLessThan(1100);
});

test('API failures are recorded and still reach the app unchanged', async () => {
  const error = new TypeError('Network request failed');
  await launch(async () => {
    throw error;
  });
  await expect(fetch(`${URL}/a`)).rejects.toBe(error);
  await wait(50);
  expect(rows('API_ERROR')[0].data.error.message).toBe(error.message);
});

test('background, return and freeze', async () => {
  const D = await launch();
  appState('background');
  jest.setSystemTime(Date.now() + 7 * 3600e3);
  appState('active');
  jest.setSystemTime(Date.now() + 20e3);
  await wait(3000);
  expect(rows('APP_BACKGROUND')).toHaveLength(1);
  expect(rows('APP_ACTIVE')).toHaveLength(1);
  expect(rows('APP_FREEZE')).toHaveLength(1);
});

test('a fatal crash is saved before the app closes, then reported on restart', async () => {
  await launch();
  global.__DEV__ = false;
  const error = new Error('boom');
  global.ErrorUtils.getGlobalHandler()(error, true);
  expect(crashed).not.toHaveBeenCalled();
  await wait(100);
  expect(rows('APP_CRASH')[0].data.error.message).toBe('boom');
  expect(crashed).toHaveBeenCalledWith(error, true);
  await launch();
  expect(rows('UNEXPECTED_EXIT')[0].data.after_js_crash).toBe(true);
});

test('killed while in use is reported; closed from background is not', async () => {
  await launch();
  appState('background');
  await wait(50);
  await launch();
  expect(rows('UNEXPECTED_EXIT')).toHaveLength(0);
  await launch();
  expect(rows('UNEXPECTED_EXIT')).toHaveLength(1);
});

test.each(['throws', 'fails', 'hangs'])(
  'when the log database %s, the app carries on',
  async mode => {
    mockState.mode = mode;
    const D = await launch(async () => ({ status: 200, json: async () => 1 }));
    const loop = {};
    loop.self = loop;
    for (let i = 0; i < 2000; i++) D.logEvent('X', loop);
    D.logEvent('X', {
      get bad() {
        throw new Error('getter');
      },
    });
    expect(await (await fetch(`${URL}/a`)).json()).toBe(1);
    global.__DEV__ = false;
    global.ErrorUtils.getGlobalHandler()(new Error('boom'), true);
    await wait(1100);
    expect(crashed).toHaveBeenCalledTimes(1);
  },
);

test('upload helpers mark only the rows that were sent', async () => {
  const D = await launch();
  const DB = require('../DB/DiagnosticLogs');
  for (let i = 0; i < 120; i++) D.logEvent('X', { i });
  await wait(500);
  const all = DB.getAllDiagnosticLogs();
  await wait(10);
  expect(await all).toHaveLength(rows().length);
  expect((await all).at(-1)).toMatchObject({
    type: 'X',
    data: { i: 119 },
    sync_to_server: false,
  });
  const read = DB.getUnsyncedDiagnosticLogs(100);
  await wait(10);
  const batch = await read;
  expect(batch).toHaveLength(100);
  expect(batch[0].sync_to_server).toBe(false);
  const mark = DB.markDiagnosticLogsSynced(batch.map(r => r.id));
  await wait(10);
  expect(await mark).toBe(true);
  expect(rows().filter(r => r.sync_to_server === 0).length).toBe(
    rows().length - 100,
  );
  // The limit is 10, but the rows that are not on the server stay.
  const unsent = rows().filter(r => r.sync_to_server === 0).length;
  DB.deleteSyncedLogsOverLimit(10);
  await wait(10);
  expect(rows()).toHaveLength(unsent);
});

test('only logs older than 20 days that are on the server are deleted', async () => {
  const D = await launch();
  ['OLD_SENT', 'OLD_UNSENT', 'NEW_SENT', 'NEW_UNSENT'].forEach(type =>
    D.logEvent(type),
  );
  await wait(50);
  const daysAgo = days => new Date(Date.now() - days * 864e5).toISOString();
  const set = mockState.db.prepare(
    'UPDATE diagnostic_logs SET timestamp = ?, sync_to_server = ? WHERE type = ?',
  );
  set.run(daysAgo(20.1), 1, 'OLD_SENT');
  set.run(daysAgo(90), 0, 'OLD_UNSENT');
  set.run(daysAgo(19.9), 1, 'NEW_SENT');
  await launch(); // Opening the app runs the clean up.
  const types = rows().map(r => r.type);
  expect(types).not.toContain('OLD_SENT');
  expect(types).toEqual(
    expect.arrayContaining(['OLD_UNSENT', 'NEW_SENT', 'NEW_UNSENT']),
  );
});

test('splash and login activity is not recorded', async () => {
  const D = await launch(async () => ({ status: 500 }), 'SplashScreen');
  mockState.net({ isConnected: true, type: 'wifi' });
  await fetch(`${URL}/a`);
  D.setDiagnosticScreen('LoginScreen');
  mockState.net({ isConnected: false });
  await fetch(`${URL}/a`);
  await wait(50);
  expect(rows().map(r => r.type)).toEqual(['APP_START']);

  D.setDiagnosticScreen('DashboardScreen');
  const pending = fetch(`${URL}/hit_token`);
  D.setDiagnosticScreen('LoginScreen');
  await pending;
  D.logEvent('POPUP_CLOSED', {});
  appState('background');
  await wait(50);
  expect(rows().map(r => r.type)).toEqual([
    'APP_START',
    'API_ERROR',
    'POPUP_CLOSED',
    'APP_BACKGROUND',
  ]);
  await launch();
  expect(rows('UNEXPECTED_EXIT')).toHaveLength(0);
});

test('successful API calls are not recorded, failures with status 200 are', async () => {
  let body = { success: true };
  await launch(async () => ({ status: 200, ok: true, json: async () => body }));
  await (await fetch(`${URL}/execute_sync`)).json();
  await wait(50);
  expect(rows('API_ERROR')).toHaveLength(0);
  body = { success: false };
  await (await fetch(`${URL}/execute_sync`)).json();
  await wait(50);
  expect(rows('API_ERROR')).toHaveLength(1);
});

test('still works on a table made with the older, wider columns', async () => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  mockState.db = new DatabaseSync(':memory:');
  mockState.db.exec(`CREATE TABLE diagnostic_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL, type TEXT NOT NULL, timestamp TEXT NOT NULL,
    user_id INTEGER, user_name TEXT, app_version TEXT, build_number TEXT,
    platform TEXT, os_version TEXT, device_model TEXT,
    free_storage_bytes INTEGER, total_storage_bytes INTEGER, network TEXT,
    app_state TEXT, screen TEXT, data TEXT,
    sync_to_server INTEGER NOT NULL DEFAULT 0);`);
  await launch();
  const all = require('../DB/DiagnosticLogs').getAllDiagnosticLogs();
  await wait(10);
  expect(Object.keys((await all)[0])).toEqual([
    'id',
    'event_id',
    'session_id',
    'type',
    'timestamp',
    'user_id',
    'free_storage_bytes',
    'total_storage_bytes',
    'data',
    'sync_to_server',
  ]);
});

test('clearing deletes every row and logging carries on', async () => {
  const D = await launch();
  const { clearDiagnosticLogs } = require('../DB/DiagnosticLogs');
  const clear = clearDiagnosticLogs();
  await wait(10);
  expect(await clear).toBe(true);
  expect(rows()).toHaveLength(0);
  D.logEvent('X');
  await wait(10);
  expect(rows()).toHaveLength(1);
  mockState.mode = 'fails';
  const failed = clearDiagnosticLogs();
  await wait(10);
  expect(await failed).toBe(false);
});

const BASIC = [
  'CAMERA_PERMISSION',
  'POPUP_OPENED',
  'POPUP_CLOSED',
  'PENDING_RECORDS_DELETED',
  'APP_INACTIVE',
  'APP_ACTIVE',
  'APP_BACKGROUND',
];
const BASIC_FIELDS = [
  'event_id',
  'id',
  'session_id',
  'sync_to_server',
  'timestamp',
  'type',
];

test.each(BASIC)(
  '%s stores, shows and uploads only basic fields',
  async type => {
    let sent;
    const D = await launch(async (url, { body }) => {
      sent = JSON.parse(body).logs;
      return { ok: true, status: 200, text: async () => '{}' };
    });
    D.setDiagnosticUserProvider(() => ({ id: 9, name: 'Dammam' }));
    D.logEvent(type, { employee_id: 7 });
    await wait(50);
    const filled = Object.entries(rows(type)[0]).filter(([, v]) => v !== null);
    expect(filled.map(([k]) => k).sort()).toEqual(BASIC_FIELDS);

    // As if an older version had saved the row with everything in it.
    mockState.db.exec(
      `UPDATE diagnostic_logs SET user_id = 9, data = '{"a":1}'`,
    );
    const all = require('../DB/DiagnosticLogs').getAllDiagnosticLogs();
    require('../Diagnostics/upload').uploadDiagnosticLogs(9, 'tok');
    await wait(100);
    for (const logs of [await all, sent]) {
      const log = logs.find(l => l.type === type);
      expect(Object.keys(log).sort()).toEqual(BASIC_FIELDS);
      expect(logs.find(l => l.type === 'APP_START').data).toEqual({ a: 1 });
    }
  },
);

test('only PUSH_SUCCESS has a build number', async () => {
  const D = await launch();
  D.logEvent('PUSH_SUCCESS', { count: 1 });
  D.logEvent('PUSH_FAILED', { count: 1 });
  await wait(50);
  expect(rows('PUSH_SUCCESS')[0].build_number).toBe('32');
  expect(rows('PUSH_FAILED')[0].build_number).toBe(null);
  // As if an older version had saved it on every row.
  mockState.db.exec("UPDATE diagnostic_logs SET build_number = '31'");
  const DB = require('../DB/DiagnosticLogs');
  const reads = [DB.getAllDiagnosticLogs(), DB.getUnsyncedDiagnosticLogs()];
  await wait(50);
  for (const logs of await Promise.all(reads)) {
    const having = logs.filter(l => 'build_number' in l).map(l => l.type);
    expect(having).toEqual(['PUSH_SUCCESS']);
  }
});

test('app_state is never shown or uploaded, a kill in use is still found', async () => {
  const D = await launch();
  D.logEvent('CAPTURE_STARTED');
  await wait(50);
  const DB = require('../DB/DiagnosticLogs');
  const reads = [DB.getAllDiagnosticLogs(), DB.getUnsyncedDiagnosticLogs()];
  await wait(50);
  for (const logs of await Promise.all(reads)) {
    expect(logs).toHaveLength(2);
    expect(logs.filter(l => 'app_state' in l)).toEqual([]);
  }
  // A tablet open for weeks: its APP_START was uploaded and cleaned up.
  mockState.db.exec("DELETE FROM diagnostic_logs WHERE type = 'APP_START'");
  await launch();
  expect(rows('UNEXPECTED_EXIT')).toHaveLength(1);
  // Opened in the background and closed there.
  mockState.db.exec(
    "UPDATE diagnostic_logs SET app_state = 'background' WHERE type = 'APP_START'",
  );
  await launch();
  expect(rows('UNEXPECTED_EXIT')).toHaveLength(1);
});

test('a kill in use is still found when the last log has basic fields', async () => {
  const D = await launch();
  D.setDiagnosticUserProvider(() => ({ id: 9 }));
  D.logEvent('CAPTURE_STARTED');
  appState('inactive');
  appState('active');
  D.logEvent('POPUP_OPENED');
  await wait(50);
  await launch();
  expect(rows('UNEXPECTED_EXIT')[0].data).toMatchObject({
    last_event: 'POPUP_OPENED',
    last_user_id: 9,
  });
  // A push that finishes after leaving the app is not a kill in use.
  appState('background');
  require('../Diagnostics').logEvent('PENDING_RECORDS_DELETED');
  await wait(50);
  await launch();
  expect(rows('UNEXPECTED_EXIT')).toHaveLength(1);
});

describe('upload to the server', () => {
  const reply = body => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
  });
  const start = async (count, server) => {
    const D = await launch(server);
    for (let i = 0; i < count; i++) {
      D.logEvent('CAPTURE_STARTED', { employee_id: i });
    }
    await wait(500);
    return require('../Diagnostics/upload').uploadDiagnosticLogs;
  };
  const unsynced = () => rows().filter(r => r.sync_to_server === 0);
  const acceptAll = jest.fn(async (url, { body }) =>
    reply({
      success: true,
      synced_event_ids: JSON.parse(body).logs.map(l => l.event_id),
      rejected_logs: [],
    }),
  );
  beforeEach(() => {
    acceptAll.mockClear();
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => console.log.mockRestore());

  test('sends everything in batches of 40, once only', async () => {
    const upload = await start(249, acceptAll);
    upload(21, 'tok');
    upload(21, 'tok'); // A second visit while the first upload is running.
    await wait(1000);
    const sent = acceptAll.mock.calls.map(c => JSON.parse(c[1].body).logs);
    expect(sent.map(l => l.length)).toEqual([...Array(6).fill(40), 10]);
    expect(new Set(sent.flat().map(l => l.event_id)).size).toBe(250);
    expect(sent[0][1]).toMatchObject({
      type: 'CAPTURE_STARTED',
      data: { employee_id: 0 },
      sync_to_server: false,
    });
    const [url, options] = acceptAll.mock.calls[0];
    const { DatabaseName } = require('../Constants/ApiConstants').default;
    expect(url).toBe(`${URL}/user/21/diagnostic/push_logs?db=${DatabaseName}`);
    expect(options.method).toBe('POST');
    expect(options.headers.Authorization).toBe('Bearer tok');
    expect(unsynced()).toHaveLength(0);

    upload(21, 'tok');
    await wait(1000);
    expect(acceptAll).toHaveBeenCalledTimes(7);
  });

  test('rejected logs are finished, unstored and missing ones are retried', async () => {
    const upload = await start(3, async (url, { body }) => {
      const ids = JSON.parse(body).logs.map(l => l.event_id);
      return reply({
        success: true,
        synced_event_ids: [ids[0]],
        rejected_logs: [
          { event_id: ids[1], error: 'timestamp is not a valid date' },
          { event_id: ids[2], error: 'could not be stored' },
        ],
      });
    });
    upload(21, 'tok');
    await wait(1000);
    expect(rows().map(r => r.sync_to_server)).toEqual([1, 1, 0, 0]);
  });

  test.each([
    ['401', async () => ({ ok: false, status: 401, text: async () => '{}' })],
    ['success false', async () => reply({ success: false })],
    ['offline', () => Promise.reject(new TypeError('Network request failed'))],
    [
      'no answer',
      (url, { signal }) =>
        new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(new Error('Aborted'))),
        ),
    ],
  ])('%s: nothing is marked and the next visit retries', async (_, bad) => {
    let server = bad;
    const upload = await start(2, (...args) => server(...args));
    upload(21, 'tok');
    await wait(31000);
    expect(rows()).toHaveLength(3); // No log about the failed upload.
    expect(unsynced()).toHaveLength(3);
    server = acceptAll;
    upload(21, 'tok');
    await wait(1000);
    expect(unsynced()).toHaveLength(0);
  });
});
