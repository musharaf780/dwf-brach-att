// Sends the diagnostic logs that are not on the server yet.
// Like the rest of this folder it must never throw into the code calling it.
import ApiConstants from '../Constants/ApiConstants';
import {
  getUnsyncedDiagnosticLogs,
  markDiagnosticLogsSynced,
} from '../DB/DiagnosticLogs';
import { fetchWithoutLogging } from './index';

const BATCH_SIZE = 40; // Logs sent in one request. The API accepts up to 100.
const REQUEST_TIMEOUT_MS = 30 * 1000;
// The only rejection the server asks us to send again.
const RETRY_ERROR = 'could not be stored';

let uploading = false;

// Development only, and never the token.
const debug = (label, value) => {
  if (__DEV__) console.log(`[push_logs] ${label}`, value);
};

const parseData = text => {
  try {
    return JSON.parse(text) ?? {};
  } catch (e) {
    return {};
  }
};

// Resolves with the server's answer, or null when nothing was stored.
const postLogs = async (userId, token, logs) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const body = JSON.stringify({ logs });
  debug(`REQUEST (${logs.length} logs):`, body);
  try {
    // Not the logged fetch, otherwise a failed upload would create more logs.
    const response = await fetchWithoutLogging(
      `${ApiConstants.BaseUrl}/user/${userId}/diagnostic/push_logs?db=${ApiConstants.DatabaseName}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body,
        signal: controller.signal,
      },
    );
    const text = await response.text();
    debug(`RESPONSE ${response.status}:`, text);
    if (!response.ok) return null;
    const result = JSON.parse(text);
    return result?.success && Array.isArray(result.synced_event_ids)
      ? result
      : null;
  } finally {
    clearTimeout(timer);
  }
};

export const uploadDiagnosticLogs = async (userId, token) => {
  if (!userId || !token || uploading) return;
  uploading = true;
  try {
    let lastId = 0;
    let rows;
    do {
      // Moving past lastId means a log that stays unsynced is tried once per
      // upload and never holds back the logs after it.
      rows = await getUnsyncedDiagnosticLogs(BATCH_SIZE, lastId);
      if (!rows.length) return;
      lastId = rows[rows.length - 1].id;

      const result = await postLogs(
        userId,
        token,
        rows.map(row =>
          'data' in row ? { ...row, data: parseData(row.data) } : row,
        ),
      );
      if (!result) return;

      // Rejected logs can never be stored, so they are finished with as well.
      const done = new Set(result.synced_event_ids);
      (result.rejected_logs || []).forEach(({ event_id, error }) => {
        if (error && !String(error).includes(RETRY_ERROR)) done.add(event_id);
      });
      await markDiagnosticLogsSynced(
        rows.filter(row => done.has(row.event_id)).map(row => row.id),
      );
    } while (rows.length === BATCH_SIZE);
  } catch (e) {
    debug('FAILED:', String(e));
    // Offline or timed out: the logs stay unsynced for the next visit.
  } finally {
    uploading = false;
  }
};
