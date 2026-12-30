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
    user_name: 'Dammam',
    build_number: '32',
    free_storage_bytes: 5e9,
    app_state: 'active',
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
  expect(rows('APP_ACTIVE')[0].data.away_ms).toBe(7 * 3600e3);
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
  DB.pruneDiagnosticLogs(10);
  await wait(10);
  expect(rows()).toHaveLength(10);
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
    'user_name',
    'build_number',
    'free_storage_bytes',
    'total_storage_bytes',
    'app_state',
    'screen',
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

  test('sends everything in batches of 100, once only', async () => {
    const upload = await start(249, acceptAll);
    upload(21, 'tok');
    upload(21, 'tok'); // A second visit while the first upload is running.
    await wait(1000);
    const sent = acceptAll.mock.calls.map(c => JSON.parse(c[1].body).logs);
    expect(sent.map(l => l.length)).toEqual([100, 100, 50]);
    expect(new Set(sent.flat().map(l => l.event_id)).size).toBe(250);
    expect(sent[0][1]).toMatchObject({
      type: 'CAPTURE_STARTED',
      data: { employee_id: 0 },
      sync_to_server: false,
    });
    const [url, options] = acceptAll.mock.calls[0];
    const { DatabaseName } = require('../Constants/ApiConstants').default;
    expect(url).toBe(
      `${URL}/user/21/diagnostic/push_logs?db=${DatabaseName}`,
    );
    expect(options.method).toBe('POST');
    expect(options.headers.Authorization).toBe('Bearer tok');
    expect(unsynced()).toHaveLength(0);

    upload(21, 'tok');
    await wait(1000);
    expect(acceptAll).toHaveBeenCalledTimes(3);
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
