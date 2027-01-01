import ApiConstants from '../../Constants/ApiConstants';
import { DiagnosticType, logEvent } from '../../Diagnostics';
import { ShowToast } from '../../Components/ShowToast';
import { UpdateAuthDataAction } from './AuthAction';

export const RefreshResult = Object.freeze({
  REFRESHED: 'REFRESHED',
  // The server refused the refresh token: the user has to log in again.
  REJECTED: 'REJECTED',
  // Server down, no connection or unclear answer: try again later.
  UNAVAILABLE: 'UNAVAILABLE',
});

// A token this new that is already refused will not be fixed by another refresh.
const JUST_REFRESHED_MS = 60 * 1000;

// The refresh running now. Everyone who needs one shares it, because the server
// may accept each refresh token only once.
let runningRefresh = null;
let lastRefresh = { access_token: null, at: 0 };

const refreshSession = async (dispatch, getState) => {
  const session = getState().auth.loginSuccess;
  if (!session?.refresh_token) return RefreshResult.REJECTED;

  let status;
  try {
    const response = await fetch(
      `${ApiConstants.BaseUrl}/authentication/oauth2/token?client_id=${ApiConstants.Client_id}&client_secret=${ApiConstants.Client_secret}&refresh_token=${session.refresh_token}&grant_type=refresh_token&db=${ApiConstants.DatabaseName}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        redirect: 'follow',
      },
    );
    status = response.status;
    const result = await response.json().catch(() => null);

    // Logged out, or someone else logged in, while waiting for the server.
    if (getState().auth.loginSuccess?.refresh_token !== session.refresh_token) {
      return RefreshResult.UNAVAILABLE;
    }

    if (result?.success && result.access_token && result.refresh_token) {
      const saved = await dispatch(
        UpdateAuthDataAction({
          access_token: result.access_token,
          refresh_token: result.refresh_token,
        }),
      );
      if (saved) {
        lastRefresh = { access_token: result.access_token, at: Date.now() };
        return RefreshResult.REFRESHED;
      }
    }
  } catch (error) {
    console.log('Session refresh error:', error.message);
  }

  logEvent(DiagnosticType.SESSION_REFRESH_FAILED, { status });
  return status === 400 || status === 401
    ? RefreshResult.REJECTED
    : RefreshResult.UNAVAILABLE;
};

export const RefreshSessionAction = () => (dispatch, getState) => {
  if (!runningRefresh) {
    runningRefresh = refreshSession(dispatch, getState).finally(() => {
      runningRefresh = null;
    });
  }
  return runningRefresh;
};

// Asks the server if the session is still valid and refreshes an expired one.
// onExpired (go to Login) is called only when the server answers 401 and then
// refuses the refresh token too. Any other error keeps the user logged in.
export const CheckSessionAction = (checked_by, onExpired) => {
  return async (dispatch, getState) => {
    const currentToken = () => getState().auth.loginSuccess?.access_token;
    const token = currentToken();
    if (!token) return;

    try {
      const { status } = await fetch(
        `${ApiConstants.BaseUrl}/employee/hit_token`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
          redirect: 'follow',
        },
      );
      if (status === 200) return;

      logEvent(DiagnosticType.SESSION_CHECK_FAILED, { checked_by, status });
      if (status !== 401) return;
      // Already refreshed or logged out: this answer is about an old token.
      if (currentToken() !== token) return;

      const justRefreshed =
        token === lastRefresh.access_token &&
        Date.now() - lastRefresh.at < JUST_REFRESHED_MS;
      if (justRefreshed) return;

      const result = await dispatch(RefreshSessionAction());
      if (result !== RefreshResult.REJECTED) return;
      // Another check may have sent the user to Login already.
      if (currentToken() !== token) return;
      ShowToast('error', 'Session expired', 'Please log in again.');
      onExpired();
    } catch (error) {
      console.log('Session check error:', error.message);
    }
  };
};
