// Records what happens in the app into the diagnostic_logs table.
// Rule for this file: it must never throw into, or delay, the code calling it.
import { AppState } from 'react-native';
import DeviceInfo from 'react-native-device-info';
import NetInfo from '@react-native-community/netinfo';
import ApiConstants from '../Constants/ApiConstants';
import {
  initDiagnosticLogsDB,
  insertDiagnosticLogs,
  getLastDiagnosticLog,
  deleteSyncedLogsBefore,
  deleteSyncedLogsOverLimit,
} from '../DB/DiagnosticLogs';
import { BASIC_TYPES, DiagnosticType } from './DiagnosticTypes';
import { toSafeJson, safeUrl } from './sanitize';

export { DiagnosticType };

// Set to false to switch the whole feature off.
const DIAGNOSTICS_ENABLED = true;

const KEEP_MS = 20 * 24 * 60 * 60 * 1000; // 20 days
const MAX_ROWS_LOW_STORAGE = 2000;
const LOW_STORAGE_BYTES = 200 * 1024 * 1024;
const MAX_QUEUE = 500;
const BATCH_SIZE = 50;
const WRITE_TIMEOUT_MS = 10000;
const CRASH_WRITE_MS = 1000;
const TICK_MS = 2000;
const FREEZE_MS = 5000;
const STORAGE_REFRESH_MS = 60 * 1000;

// Network changes and failed API calls on these screens are not recorded. App
// start, background, crashes and anything the dashboard finishes late still are.
const UNTRACKED_SCREENS = ['SplashScreen', 'LoginScreen'];

const now = () => Date.now();
const newId = () =>
  `${now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

const sessionId = newId();
let installed = false;
let ready = false;
let installing = Promise.resolve();
let queue = [];
let writing = null;
let failures = 0;
let written = 0;
let getUser = () => null;
let screen = null;
let network = null;
let buildNumber = null;
let storage = { free: null, total: null, at: 0 };
let lastTick = now();
let leftAt = null;

// No screen yet means the app is still opening the splash screen.
const onUntrackedScreen = () => !screen || UNTRACKED_SCREENS.includes(screen);

const quiet = fn => {
  try {
    return fn();
  } catch (e) {
    return undefined;
  }
};

const withTimeout = (promise, ms) =>
  new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(false);
      },
    );
  });

const refreshStorage = async () => {
  if (now() - storage.at < STORAGE_REFRESH_MS) return;
  storage.at = now();
  try {
    const [free, total] = await Promise.all([
      DeviceInfo.getFreeDiskStorage(),
      DeviceInfo.getTotalDiskCapacity(),
    ]);
    storage.free = free >= 0 ? free : null;
    storage.total = total >= 0 ? total : null;
  } catch (e) {}
};

// Logs that are not on the server yet are never deleted here, however old.
const prune = async () => {
  await deleteSyncedLogsBefore(new Date(now() - KEEP_MS));
  if (storage.free !== null && storage.free < LOW_STORAGE_BYTES) {
    await deleteSyncedLogsOverLimit(MAX_ROWS_LOW_STORAGE);
  }
};

const drain = async () => {
  while (queue.length) {
    const batch = queue.slice(0, BATCH_SIZE);
    const ok = await withTimeout(insertDiagnosticLogs(batch), WRITE_TIMEOUT_MS);
    if (ok) {
      failures = 0;
    } else {
      failures += 1;
      // Leave the batch queued and try again with the next event. After three
      // failures drop it, so one bad row cannot block everything behind it.
      if (failures < 3) return;
      failures = 0;
    }
    const done = new Set(batch);
    queue = queue.filter(log => !done.has(log));
    written += batch.length;
    if (written >= 500) {
      written = 0;
      await withTimeout(prune(), WRITE_TIMEOUT_MS);
    }
  }
};

const flush = () => {
  if (!ready) return Promise.resolve();
  if (!writing) {
    writing = drain()
      .catch(() => {})
      .then(() => {
        writing = null;
      });
  }
  return writing;
};

const buildLog = (type, data) => {
  const basic = {
    event_id: newId(),
    session_id: sessionId,
    type,
    timestamp: new Date().toISOString(),
  };
  if (BASIC_TYPES.has(type)) return basic;
  const user = quiet(getUser) || {};
  return {
    ...basic,
    user_id: user.id,
    // Only needed to know which build sent the attendance.
    build_number: type === DiagnosticType.PUSH_SUCCESS ? buildNumber : null,
    free_storage_bytes: storage.free,
    total_storage_bytes: storage.total,
    // Never shown or uploaded. The next launch uses it to detect a kill.
    app_state: type === DiagnosticType.APP_START ? AppState.currentState : null,
    data: toSafeJson(data),
  };
};

export const logEvent = (type, data) => {
  if (!DIAGNOSTICS_ENABLED || !installed) return;
  quiet(() => {
    queue.push(buildLog(type, data));
    if (queue.length > MAX_QUEUE) queue.shift();
    flush();
    refreshStorage();
  });
};

export const setDiagnosticUserProvider = provider => {
  getUser = provider;
};

// Only used to skip the untracked screens. It is not saved in the logs.
export const setDiagnosticScreen = name => {
  if (name) screen = name;
};

const watchAppState = () => {
  let previous = AppState.currentState;
  AppState.addEventListener('change', next => {
    quiet(() => {
      lastTick = now();
      if (next === previous) return;
      const from = previous;
      previous = next;
      if (next === 'active') {
        const awayMs = leftAt === null ? null : now() - leftAt;
        leftAt = null;
        logEvent(DiagnosticType.APP_ACTIVE, { from, away_ms: awayMs });
      } else {
        if (leftAt === null) leftAt = now();
        logEvent(
          next === 'background'
            ? DiagnosticType.APP_BACKGROUND
            : DiagnosticType.APP_INACTIVE,
          { from },
        );
      }
    });
  });
  AppState.addEventListener('memoryWarning', () =>
    logEvent(DiagnosticType.MEMORY_WARNING),
  );
};

const watchFreeze = () => {
  setInterval(() => {
    quiet(() => {
      const late = now() - lastTick - TICK_MS;
      lastTick = now();
      // Timers stop in the background, so a late tick only counts when active.
      if (AppState.currentState !== 'active' || leftAt !== null) return;
      if (late > FREEZE_MS) {
        logEvent(DiagnosticType.APP_FREEZE, { frozen_ms: late });
      }
    });
  }, TICK_MS);
};

const watchNetwork = () => {
  NetInfo.addEventListener(state => {
    quiet(() => {
      const next = state.isConnected ? state.type : 'offline';
      if (next === network) return;
      const from = network;
      network = next;
      if (onUntrackedScreen()) return;
      logEvent(DiagnosticType.NETWORK_CHANGE, {
        from,
        to: next,
        internet_reachable: state.isInternetReachable,
      });
    });
  });
};

const watchErrors = () => {
  const ErrorUtils = global.ErrorUtils;
  const original = ErrorUtils?.getGlobalHandler?.();
  if (original) {
    ErrorUtils.setGlobalHandler((error, isFatal) => {
      logEvent(isFatal ? DiagnosticType.APP_CRASH : DiagnosticType.JS_ERROR, {
        error,
      });
      if (!isFatal || __DEV__) return original(error, isFatal);
      // The original handler closes the app at once. Give the log a moment to
      // reach the disk first, then let the crash go on exactly as before.
      withTimeout(installing.then(flush), CRASH_WRITE_MS).then(() =>
        // Outside the promise, so an error it throws is not swallowed.
        setTimeout(() => original(error, isFatal), 0),
      );
    });
  }
  // React Native only reports these in development.
  if (!__DEV__) {
    global.HermesInternal?.enablePromiseRejectionTracker?.({
      allRejections: true,
      onUnhandled: (_, error) =>
        logEvent(DiagnosticType.UNHANDLED_REJECTION, { error }),
    });
  }
};

// Use this for the diagnostics upload, otherwise every upload logs itself.
export let fetchWithoutLogging = (...args) => global.fetch(...args);

const watchApi = () => {
  const originalFetch = global.fetch;
  if (typeof originalFetch !== 'function') return;
  fetchWithoutLogging = originalFetch;

  global.fetch = (input, init) => {
    const url = String(input?.url || input);
    const request = originalFetch(input, init);
    if (!url.startsWith(ApiConstants.BaseUrl)) return request;
    // Decided when the call starts, so every request keeps its response.
    if (onUntrackedScreen()) return request;

    const startedAt = now();
    const info = {
      request_id: newId(),
      method: init?.method || 'GET',
      url: safeUrl(url),
    };
    const ms = () => now() - startedAt;

    return request.then(
      response => {
        quiet(() => {
          if (!response.ok) {
            logEvent(DiagnosticType.API_ERROR, {
              ...info,
              status: response.status,
              stage: 'http status',
              duration_ms: ms(),
            });
          }
          // Look at the body only when the app itself reads it.
          const readJson = response.json.bind(response);
          response.json = () =>
            readJson().then(
              body => {
                // The server can also report a failure with status 200.
                if (!response.ok || body?.success === false || body?.error) {
                  logEvent(DiagnosticType.API_ERROR, {
                    ...info,
                    status: response.status,
                    stage: 'response body',
                    body,
                  });
                }
                return body;
              },
              error => {
                logEvent(DiagnosticType.API_ERROR, {
                  ...info,
                  status: response.status,
                  stage: 'reading response',
                  error,
                });
                throw error;
              },
            );
        });
        return response;
      },
      error => {
        logEvent(DiagnosticType.API_ERROR, {
          ...info,
          stage: 'network',
          duration_ms: ms(),
          error,
        });
        throw error;
      },
    );
  };
};

const reportPreviousSession = last => {
  // Leaving the app normally always records inactive/background first. If the
  // last thing we know is "active", the app died while it was in use.
  if (!last || last.session_id === sessionId || last.app_state !== 'active') {
    return;
  }
  logEvent(DiagnosticType.UNEXPECTED_EXIT, {
    previous_session: last.session_id,
    last_event: last.type,
    last_event_at: last.timestamp,
    last_user_id: last.user_id,
    after_js_crash: last.type === DiagnosticType.APP_CRASH,
  });
};

const install = async () => {
  installed = true;
  buildNumber = quiet(() => DeviceInfo.getBuildNumber());
  quiet(watchErrors);
  quiet(watchApi);
  quiet(watchAppState);
  quiet(watchNetwork);
  quiet(watchFreeze);

  try {
    refreshStorage();
    await withTimeout(initDiagnosticLogsDB(), WRITE_TIMEOUT_MS);
    const last = await withTimeout(getLastDiagnosticLog(), WRITE_TIMEOUT_MS);
    // Events that happened while the database was opening stay behind these.
    const early = queue;
    queue = [];
    reportPreviousSession(last);
    logEvent(DiagnosticType.APP_START, {
      utc_offset_minutes: -new Date().getTimezoneOffset(),
    });
    queue = queue.concat(early);
    ready = true;
    await flush();
    await withTimeout(prune(), WRITE_TIMEOUT_MS);
  } catch (e) {
    ready = true;
  }
};

export const installDiagnostics = () => {
  if (DIAGNOSTICS_ENABLED && !installed) {
    installing = install().catch(() => {});
  }
  return installing;
};
