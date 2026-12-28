import { NavigationContainer, DefaultTheme } from '@react-navigation/native';
import { createStackNavigator } from '@react-navigation/stack';

import SplashScreen from '../Screens/Auth/SplashScreen';
import { ThemeColors } from '../Constants/Color';
import LoginScreen from '../Screens/Auth/LoginScreen';
import DashboardScreen from '../Screens/DashboardScreen';
import PendingShift from '../Screens/PendingShift';
import { setDiagnosticScreen } from '../Diagnostics';
const Stack = createStackNavigator();
const MyTheme = {
  ...DefaultTheme,
  colors: {
    ...DefaultTheme.colors,
    background: ThemeColors.primary,
  },
};

const MainNavigator = () => {
  return (
    <NavigationContainer
      theme={MyTheme}
      onReady={() => setDiagnosticScreen('SplashScreen')}
      onStateChange={state =>
        setDiagnosticScreen(state?.routes?.[state.index]?.name)
      }
    >
      <Stack.Navigator
        detachInactiveScreens={false}
        screenOptions={{
          headerShown: false,
        }}
      >
        <Stack.Screen name="SplashScreen" component={SplashScreen} />
        <Stack.Screen name="LoginScreen" component={LoginScreen} />
        <Stack.Screen name="DashboardScreen" component={DashboardScreen} />
        <Stack.Screen name="PendingShift" component={PendingShift} />
      </Stack.Navigator>
    </NavigationContainer>
  );
};

export default MainNavigator;
