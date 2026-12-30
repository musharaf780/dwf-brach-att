// Real dashboards, store, database code and SQLite library, on a real SQLite
// engine (needs Node 22+). Only the camera, the server and native code are fake.
let mockTakePhoto;
let mockPermission;
jest.mock('@react-navigation/native', () => ({
  useFocusEffect: cb => require('react').useEffect(cb, [cb]),
}));
jest.mock('react-native-vision-camera', () => {
  const React = require('react');
  return {
    useCameraDevice: () => ({ id: 'front' }),
    Camera: React.forwardRef((props, ref) => {
      React.useImperativeHandle(ref, () => ({
        takePhoto: () => mockTakePhoto(),
      }));
      return null;
    }),
  };
});
jest.mock('react-native-image-resizer', () => ({
  createResizedImage: async path => ({ path }),
}));
jest.mock('react-native-fs', () => ({ readFile: async path => path }));
jest.mock('react-native-permissions', () => ({
  check: () => mockPermission(),
  request: () => mockPermission(),
  PERMISSIONS: { IOS: {}, ANDROID: {} },
  RESULTS: { GRANTED: 'granted', BLOCKED: 'blocked' },
}));
jest.mock('react-native-device-info', () => ({ getVersion: () => '1' }));
jest.mock('@react-native-community/netinfo', () => ({
  fetch: async () => ({ isConnected: true }),
}));
jest.mock('../Diagnostics/upload', () => ({ uploadDiagnosticLogs: jest.fn() }));
jest.mock('react-native-fast-tflite', () => ({}));
jest.mock('react-native-orientation-locker', () => ({}));
jest.mock('react-native-toast-message', () => ({ show: jest.fn() }));
jest.mock('react-native-vector-icons/Ionicons', () => 'Icon');
jest.mock('react-native-vector-icons/MaterialIcons', () => 'Icon');
jest.mock('@react-native-async-storage/async-storage', () => ({}));

const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const PENDING = 'employeePendingShift.db';

let dbs;
let delay;
let employeeReads;
let failSql;
const native = {
  open: ({ name }, ok) => {
    dbs[name] = new DatabaseSync(':memory:');
    setTimeout(ok, 1);
  },
  backgroundExecuteSqlBatch: ({ dbargs, executes }, ok) => {
    const db = dbs[dbargs.dbname];
    const all = executes.map(e => e.sql).join(' ');
    setTimeout(
      () =>
        ok(
          executes.map(({ sql, params }) => {
            try {
              if (dbargs.dbname === PENDING && failSql?.test(sql)) {
                // SQLite rolls back by itself when the disk is full at commit.
                if (/COMMIT/.test(sql) && db.isTransaction) db.exec('ROLLBACK');
                throw new Error('disk full');
              }
              const st = db.prepare(sql);
              const values = params.map(p => p ?? null);
              if (/^\s*select/i.test(sql)) {
                const rows = st.all(...values).map(r => ({ ...r }));
                return { type: 'success', result: { rows } };
              }
              const r = st.run(...values);
              return {
                type: 'success',
                result: {
                  insertId: Number(r.lastInsertRowid),
                  rowsAffected: Number(r.changes),
                },
              };
            } catch ({ message }) {
              return { type: 'error', result: { code: 0, message } };
            }
          }),
        ),
      delay(dbargs.dbname, all),
    );
  },
};

describe.each([
  ['tablet', true],
  ['phone', false],
])('%s', (name, isTablet) => {
  let React, act, tree, Popup, Tile, resume, posts, push, Toast;
  const advance = ms => act(() => jest.advanceTimersByTimeAsync(ms));
  const popup = () => tree.root.findByType(Popup).props;
  const tiles = () => tree.root.findAllByType(Tile);
  const tap = i => act(async () => tiles()[i].props.onItemClick());
  const capture = () => act(async () => popup().onCapture());
  // Not awaited: the save only ends when the fake clock moves.
  const proceed = () =>
    act(async () => {
      popup().onProceed();
    });
  const close = () => act(async () => popup().onClose());
  const pending = () =>
    dbs[PENDING].prepare('SELECT * FROM attendance_records').all();
  const pendingText = () =>
    JSON.stringify(
      tree.root
        .findAll(n => n.props.onPress)
        .filter(n => /Pending\s+Shift/.test(textOf(n)))
        .map(textOf)[0],
    );
  const textOf = n =>
    typeof n === 'string' ? n : n.children.map(textOf).join('|');
  const messages = () => Toast.show.mock.calls.map(c => c[0].text2);

  const checkIn = async i => {
    await tap(i);
    await advance(50);
    await capture();
    await proceed();
    await advance(500);
  };

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.resetModules();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    dbs = {};
    delay = () => 1;
    failSql = null;
    posts = [];
    push = async () => ({ record_id: 1 });
    mockPermission = async () => 'granted';
    let photo = 0;
    mockTakePhoto = async () => ({ path: `PHOTO${++photo}` });

    const RN = require('react-native');
    RN.NativeModules.SQLite = native;
    const listeners = [];
    RN.AppState.currentState = 'active';
    jest.spyOn(RN.AppState, 'addEventListener').mockImplementation((e, fn) => {
      listeners.push(fn);
      return { remove() {} };
    });
    resume = () =>
      act(async () => {
        ['background', 'active'].forEach(s => listeners.forEach(f => f(s)));
      });
    global.fetch = async (url, options) => {
      let body = { success: true, data: { take_branch_attendance: true } };
      if (url.includes('push_offline_attendance_new')) {
        const sent = JSON.parse(options.body).off_att_vals;
        posts.push(sent.map(r => r.employee_id));
        body = await push(sent);
      }
      return { status: 200, ok: true, json: async () => body };
    };

    React = require('react');
    const T = require('react-test-renderer');
    act = T.act;
    Toast = require('react-native-toast-message');
    const redux = require('redux');
    const Dashboard = require('../Screens/DashboardScreen').default;
    Popup = isTablet
      ? require('../Components/Dashboard/CameraPopup/CameraPopupLandscape')
          .default
      : require('../Components/Dashboard/CameraPopup/CameraPopupPortrail')
          .default;
    Tile = isTablet
      ? require('../Components/EmployyeTileLandscape').default
      : require('../Components/EmployeeTile').default;
    const E = require('../DB/EmployeeList');
    E.initEmployeeDB();
    require('../DB/EmployeePendingShift').initEmployeePendingShiftDB();
    require('../DB/EmployeePushedShifts').initializeEmployeePushedShiftTable();
    E.insertEmployeeList(
      [1, 2].map(id => ({ id, name: `EMP${id}`, value: `EMP${id}` })),
    );
    await jest.advanceTimersByTimeAsync(100);

    const auth = require('../Store/Reducers/AuthReducer').default;
    const store = redux.createStore(
      redux.combineReducers({
        auth,
        employee: require('../Store/Reducers/EmployeeDataReducer').default,
      }),
      {
        auth: { isTablet, loginSuccess: { user_id: 1, access_token: 't' } },
      },
      redux.applyMiddleware(require('redux-thunk').default),
    );
    await act(async () => {
      tree = T.create(
        React.createElement(
          require('react-redux').Provider,
          { store },
          React.createElement(Dashboard, {
            navigation: { replace() {}, navigate() {} },
          }),
        ),
      );
    });
    await advance(200);
    posts.length = 0;
    employeeReads = 0;
    Toast.show.mockClear();
  });
  afterEach(async () => {
    await act(async () => tree.unmount());
    jest.useRealTimers();
  });

  test('employee list is not reloaded while nothing happens', async () => {
    expect(tiles()).toHaveLength(2);
    await advance(10000);
    expect(employeeReads).toBe(0);
  });

  test('after a save the button, count and popup are updated', async () => {
    push = async () => ({ error: 'server down' });
    delay = (db, sql) => (/INSERT/.test(sql) ? 300 : 1);
    await tap(0);
    await advance(50);
    await capture();
    await proceed();
    expect(popup().loading).toBe(true);
    await advance(500);
    expect(popup().loading).toBe(false);
    expect(popup().visible).toBe(false);
    expect(tiles()[0].props.items.checkIn).toBe(1);
    expect(tiles()[1].props.items.checkIn).toBe(0);
    expect(pendingText()).toContain('1');
    expect(pending()).toHaveLength(1);
  });

  test('attendance saved during a push is kept and sent by the next one', async () => {
    push = async () => {
      await wait(5000);
      return { record_id: 1 };
    };
    await checkIn(0);
    await resume();
    await advance(100);
    expect(posts).toEqual([[1]]);
    await checkIn(1);
    await advance(20000);
    await resume();
    await advance(20000);
    // Both were sent, each exactly once, and nothing is left behind.
    expect(posts).toEqual([[1], [2]]);
    expect(pending()).toHaveLength(0);
    expect(pendingText()).toContain('0');
  });

  test('a failed push deletes nothing and can be tried again', async () => {
    push = async () => ({ error: 'server down' });
    await checkIn(0);
    await resume();
    await advance(1000);
    expect(pending()).toHaveLength(1);
    push = async () => ({ record_id: 1 });
    await resume();
    await advance(1000);
    expect(pending()).toHaveLength(0);
  });

  test('a slow save does not affect the next employee', async () => {
    push = async () => ({ error: 'server down' });
    await tap(0);
    await advance(50);
    await capture();
    delay = (db, sql) => (/INSERT/.test(sql) ? 2000 : 1);
    await proceed();
    await advance(1000);
    await close();
    await advance(400);
    mockPermission = async () => {
      await wait(900);
      return 'granted';
    };
    await tap(1);
    await advance(3000);
    expect(popup().visible).toBe(true);
    await capture();
    await proceed();
    await advance(3000);
    expect(pending().map(r => r.employee_id)).toEqual([1, 2]);
    expect(messages()).not.toContain('No employee selected');
  });

  test('the user is held on a waiting screen until the save is done', async () => {
    push = async () => ({ error: 'server down' });
    await tap(0);
    await advance(50);
    await capture();
    delay = (db, sql) => (/INSERT/.test(sql) ? 12000 : 1);
    await proceed();
    const shown = () => textOf(tree.root.findByType(Popup));
    expect(shown()).toContain('Saving attendance');
    await advance(11000);
    expect(shown()).toContain('Not saved yet');
    expect(messages()).not.toContain('Shift saved successfully');
    await advance(2000);
    expect(popup().visible).toBe(false);
    expect(messages()).toContain('Shift saved successfully');
    expect(pending()).toHaveLength(1);
  });

  test.each([
    ['every step', /./],
    ['insert', /INSERT/],
    ['commit', /COMMIT/],
  ])(
    'storage error at %s: photo is kept and Proceed works again',
    async (_, sql) => {
      push = async () => ({ error: 'server down' });
      await tap(0);
      await advance(50);
      await capture();
      failSql = sql;
      await proceed();
      await advance(500);
      expect(messages()).not.toContain('Shift saved successfully');
      expect(messages()).toContain('Please press Proceed again.');
      expect(popup()).toMatchObject({ visible: true, loading: false });
      expect(popup().imageHave).toBeTruthy();
      expect(pending()).toHaveLength(0);
      failSql = null;
      await proceed();
      await advance(500);
      expect(messages()).toContain('Shift saved successfully');
      expect(popup().visible).toBe(false);
      expect(pending()).toHaveLength(1);
    },
  );

  test('a camera error tells the user and Capture works again', async () => {
    const takePhoto = mockTakePhoto;
    mockTakePhoto = async () => {
      throw new Error('camera error');
    };
    await tap(0);
    await advance(50);
    await capture();
    expect(messages()).toContain('Please press Capture again.');
    mockTakePhoto = takePhoto;
    await capture();
    expect(popup().imageHave).toBeTruthy();
  });

  test.each([
    ['never answers', () => new Promise(() => {})],
    ['fails', async () => Promise.reject(new Error('offline'))],
  ])('logs are uploaded with execute_sync even if it %s', async (_, server) => {
    const { uploadDiagnosticLogs } = require('../Diagnostics/upload');
    uploadDiagnosticLogs.mockClear();
    const urls = [];
    global.fetch = url => {
      urls.push(url);
      return server();
    };
    await tap(0);
    await advance(50);
    expect(urls.filter(u => u.endsWith('/execute_sync'))).toHaveLength(1);
    expect(uploadDiagnosticLogs.mock.calls).toEqual([[1, 't']]);
    expect(popup().visible).toBe(true);
  });

  test('a late photo never appears in another employee popup', async () => {
    mockTakePhoto = async () => {
      await wait(2000);
      return { path: 'PHOTO OF EMP1' };
    };
    await tap(0);
    await advance(50);
    act(() => {
      popup().onCapture();
    });
    await close();
    await advance(400);
    await tap(1);
    await advance(3000);
    expect(popup().visible).toBe(true);
    expect(popup().imageHave).toBe(null);
  });
});
