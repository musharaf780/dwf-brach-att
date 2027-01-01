import DashboardLandcape from '../Components/Dashboard/DashboardLandcape';
import DashboardPortrait from '../Components/Dashboard/DashboardPortrait';
import { useSelector } from 'react-redux';
import * as AuthAction from '../Store/Actions/AuthAction';
import { AppState } from 'react-native';
import { useDispatch } from 'react-redux';
import { useCallback } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { CheckSessionAction } from '../Store/Actions/SessionAction';
import { uploadDiagnosticLogs } from '../Diagnostics/upload';

const SplashScreen = props => {
  const { isTablet, loginSuccess } = useSelector(state => state.auth);
  const dispatch = useDispatch();


  const CheckTokenValidation = () =>
    dispatch(
      CheckSessionAction('DashboardScreen', () => {
        dispatch(AuthAction.UserLogoutAction(loginSuccess?.user_id, loginSuccess?.access_token));
        props.navigation.replace('LoginScreen');
      }),
    );

  useFocusEffect(
    useCallback(() => {
      CheckTokenValidation();
    }, [loginSuccess?.access_token]),
  );

  // Every visit to the home screen, including coming back to the app on it.
  useFocusEffect(
    useCallback(() => {
      const userId = loginSuccess?.user_id;
      const token = loginSuccess?.access_token;
      uploadDiagnosticLogs(userId, token);
      const subscription = AppState.addEventListener('change', state => {
        if (state === 'active') uploadDiagnosticLogs(userId, token);
      });
      return () => subscription.remove();
    }, [loginSuccess?.user_id, loginSuccess?.access_token]),
  );


  return isTablet ? (
    <DashboardLandcape
      onPendingPress={() => props.navigation.navigate('PendingShift')}
      logoutPress={() => {
        dispatch(AuthAction.UserLogoutAction(loginSuccess?.user_id, loginSuccess?.access_token));
        props.navigation.replace('LoginScreen');
      }}
      onNavigate={() => {
        props.navigation.replace('LoginScreen');
      }}
    />
  ) : (
    <DashboardPortrait
      onPendingPress={() => props.navigation.navigate('PendingShift')}
      logoutPress={() => {
        dispatch(AuthAction.UserLogoutAction(loginSuccess?.user_id, loginSuccess?.access_token));
        props.navigation.replace('LoginScreen');
      }}
      onNavigate={() => {
        props.navigation.replace('LoginScreen');
      }}
    />
  );
};

export default SplashScreen;
