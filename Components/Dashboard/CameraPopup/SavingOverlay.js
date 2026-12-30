import React, { useEffect, useState } from 'react';
import { ActivityIndicator, BackHandler, StyleSheet, View } from 'react-native';
import { heightPercentageToDP as hp } from 'react-native-responsive-screen';
import { ThemeColors } from '../../../Constants/Color';
import Paragraph from '../../Paragraph';

const SLOW_SAVE_MS = 10 * 1000;

// Covers the camera popup until the attendance is stored on the device.
const SavingOverlay = () => {
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOW_SAVE_MS);
    const back = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => {
      clearTimeout(timer);
      back.remove();
    };
  }, []);

  return (
    <View style={styles.overlay}>
      <ActivityIndicator size="large" color={ThemeColors.primary} />
      <Paragraph
        style={styles.text}
        text={
          slow
            ? 'Not saved yet. Please keep waiting. If this does not finish, restart the app and check Pending Shift before trying again.'
            : 'Saving attendance. Please wait and do not close the app.'
        }
      />
    </View>
  );
};

const styles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(255,255,255,0.95)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: hp('3%'),
    zIndex: 10,
    elevation: 10,
  },
  text: {
    marginTop: hp('2%'),
    fontSize: hp('2%'),
    fontWeight: 'bold',
    textAlign: 'center',
    color: ThemeColors.black,
  },
});

export default SavingOverlay;
