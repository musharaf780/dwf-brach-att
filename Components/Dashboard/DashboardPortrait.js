import React, { useEffect, useState, useRef, useCallback } from 'react';
import {
  View,
  StyleSheet,
  TextInput,
  ScrollView,
  SafeAreaView,
  TouchableOpacity,
  Image,
  Platform,
  StatusBar,
  ActivityIndicator,
  openSettings,
  Linking,
  AppState,
  Button,
} from 'react-native';
import {
  widthPercentageToDP as wp,
  heightPercentageToDP as hp,
} from 'react-native-responsive-screen';
import { ThemeColors } from '../../Constants/Color';
import IoIcon from 'react-native-vector-icons/Ionicons';
import MaterialIcons from 'react-native-vector-icons/MaterialIcons';
import { check, request, PERMISSIONS, RESULTS } from 'react-native-permissions';
import EmployeeTile from '../EmployeeTile';
import Paragraph from '../Paragraph';
import * as EmployeeDataAction from '../../Store/Actions/EmployeeDataAction';
import { useDispatch, useSelector } from 'react-redux';
import { clearEmployees, getAllEmployees, toggleEmployeeCheckIn } from '../../DB/EmployeeList';
import CameraPopupPortrail from './CameraPopup/CameraPopupPortrail';
import { Camera, useCameraDevice } from 'react-native-vision-camera';
import ImageResizer from 'react-native-image-resizer';
import { useFocusEffect } from '@react-navigation/native';
import RNFS from 'react-native-fs';
import {
  insertAttendanceRecord,
  getUnpushedRecordsCount,
  getAllAttendanceRecords,
} from '../../DB/EmployeePendingShift';
import DeviceInfo from 'react-native-device-info';
import {
  getPushedRecords,
  getPushedRecordsCount,
} from '../../DB/EmployeePushedShifts';
import { ShowToast } from '../ShowToast';
import { DiagnosticType, logEvent } from '../../Diagnostics';
import ApiConstants from '../../Constants/ApiConstants';
import PushRecordsToServerModal from '../PushRecordsToServerModal';
import NetInfo from '@react-native-community/netinfo';
import { loadTensorflowModel } from 'react-native-fast-tflite';
import { Buffer } from 'buffer';

const base64ToUint8Array = base64 => {
  const binary = Buffer.from(base64, 'base64');
  return new Uint8Array(binary);
};

const DashboardPortrait = props => {
  const { loginSuccess, userInformation } = useSelector(state => state.auth);
  const {
    loading,
    employeeList,
    pendingLoader,
    pendingShiftPostToServerStatus,
    pendingRecordsVersion,
  } = useSelector(state => state.employee);
  const [pendingCount, setPendingCounts] = useState(0);
  const [pushedCount, setPushedCounts] = useState(0);
  const isProcessingRef = useRef(false);
  const [isSaving, setIsSaving] = useState(false);
  const [allowAtt, setAllowAtt] = useState(false)

  const [imageString, setImageString] = useState(null);
  const appState = React.useRef(AppState.currentState);
  const camera = useRef(null);
  const isCapturingRef = useRef(false);
  const [showCameraPopup, setShowCameraPopup] = useState(false);
  const isiOS = Platform.OS === 'ios' ? true : false;
  const deviceFront = useCameraDevice('front');
  const [search, setSearch] = useState('');
  const selectedEmployeeRef = useRef(null);

  const dispatch = useDispatch();

  // Also records the popup closing because the user was sent to Login.
  useEffect(() => {
    if (!showCameraPopup) return;
    const openedAt = Date.now();
    const employee_id = selectedEmployeeRef.current?.id;
    logEvent(DiagnosticType.POPUP_OPENED, { employee_id });
    return () =>
      logEvent(DiagnosticType.POPUP_CLOSED, {
        employee_id,
        open_ms: Date.now() - openedAt,
      });
  }, [showCameraPopup]);

  const SyncEmployeeList = () => {
    dispatch(
      EmployeeDataAction.EmployeeListDataAction(loginSuccess.access_token),
    );
  };

  const GetTheListFromLocal = () => {
    dispatch(EmployeeDataAction.GetAllEmployeeFromLocalDB());
  };

  useEffect(() => {
    GetTheListFromLocal();
  }, []);




  const capturePhoto = async () => {
    const employee = selectedEmployeeRef.current;
    const employee_id = employee?.id;
    if (isCapturingRef.current) {
      logEvent(DiagnosticType.CAPTURE_IGNORED, {
        employee_id,
        reason: 'previous capture has not finished',
      });
      return;
    }
    isCapturingRef.current = true;

    if (camera.current == null) {
      isCapturingRef.current = false;
      logEvent(DiagnosticType.CAPTURE_IGNORED, {
        employee_id,
        reason: 'camera not ready',
      });
      ShowToast('error', 'Camera not ready', 'Please press Capture again.');
      return;
    }

    const captureStartedAt = Date.now();
    logEvent(DiagnosticType.CAPTURE_STARTED, { employee_id });
    try {
      const photo = await camera.current.takePhoto({
        flash: 'off',
      });

      const compressed = await ImageResizer.createResizedImage(
        photo.path,
        400,
        400,
        'JPEG',
        20,
        isiOS ? 0 : -90,
        undefined,
        false,
        {
          mode: 'contain',
          onlyScaleDown: false,
          compressFormat: 'JPEG',
          keepMeta: true,
        },
      );
      const base64 = await RNFS.readFile(compressed.path, 'base64');

      // The popup was closed or belongs to someone else now.
      if (selectedEmployeeRef.current !== employee) return;
      setImageString(base64);
      logEvent(DiagnosticType.IMAGE_GENERATED, {
        employee_id,
        file: compressed.path,
        width: compressed.width,
        height: compressed.height,
        file_bytes: compressed.size,
        base64_length: base64?.length,
        duration_ms: Date.now() - captureStartedAt,
      });
    } catch (error) {
      console.log('Error capturing photo:', error);
      logEvent(DiagnosticType.CAPTURE_FAILED, { employee_id, error });
      ShowToast('error', 'Photo not taken', 'Please press Capture again.');
    } finally {
      isCapturingRef.current = false;
    }
  };

  const checkInternet = async () => {
    try {
      const state = await NetInfo.fetch();
      return state.isConnected; // true or false
    } catch (error) {
      console.log('Error checking internet:', error);
      return false;
    }
  };

  const ProceedHandler = async () => {
    if (isProcessingRef.current) {
      logEvent(DiagnosticType.PROCEED_IGNORED, {
        reason: 'previous save has not finished',
      });
      return;
    }
    isProcessingRef.current = true;

    const employee = selectedEmployeeRef.current;
    const closeOwnPopup = () => {
      if (selectedEmployeeRef.current !== employee) return;
      setImageString(null);
      selectedEmployeeRef.current = null;
      setShowCameraPopup(false);
    };
    if (!employee?.id) {
      logEvent(DiagnosticType.PROCEED_IGNORED, {
        reason: 'no employee selected',
      });
      ShowToast('error', 'Employee', 'No employee selected');
      isProcessingRef.current = false;
      return;
    }

    setIsSaving(true);
    try {
      const currentDate = new Date();
      const utcDate = new Date(currentDate.toUTCString());
      const formattedDate = utcDate
        .toISOString()
        .slice(0, 19)
        .replace('T', ' ');

      const padZeros = num => String(num).padStart(6, '0');
      const formatMs = num => String(num).padEnd(3, '0').slice(0, 3);

      const [dateParts, timeParts] = formattedDate
        .split(' ')
        .map(part => part.split(/[-:]/));

      const ModifiedUniqueString = `${dateParts[0]}${dateParts[1]}${dateParts[2]
        }${timeParts[0]}${timeParts[1]}${timeParts[2]}${formatMs(
          currentDate.getMilliseconds(),
        )}${padZeros(employee.id)}${employee?.checkIn ? 2 : 1}`;

      const data = {
        api_call_for: employee.checkIn ? 'checkout' : 'checkin',
        employee_id: employee.id,
        emp_name: employee.value,
        add_date_flag: true,
        last_sync_seq: ModifiedUniqueString,
        isPushed: 0,
        createAt: '2025-12-20 08:45:16',
        attachment: {
          name: currentDate.toString(),
          type: 'binary',
          datas: imageString, // base64 already small
        },
      };

      const attendance = {
        employee_id: data.employee_id,
        employee_name: data.emp_name,
        action: data.api_call_for,
        last_sync_seq: data.last_sync_seq,
        base64_length: imageString?.length,
      };
      logEvent(DiagnosticType.PROCEED_STARTED, attendance);

      const insertResult = await insertAttendanceRecord(data);
      logEvent(DiagnosticType.ATTENDANCE_SAVED, {
        ...attendance,
        local_id: insertResult?.insertId,
      });

      if (insertResult) {
        // Refreshes the Check In/Out button and the pending count.
        toggleEmployeeCheckIn(employee.id).then(GetTheListFromLocal);
        closeOwnPopup();
        ShowToast(
          'success',
          'Attendance session',
          'Shift saved successfully',
        );
      }
    } catch (error) {
      logEvent(DiagnosticType.ATTENDANCE_SAVE_FAILED, {
        employee_id: employee.id,
        error,
      });
      // The popup and photo stay, so the save can be tried again.
      ShowToast(
        'error',
        `NOT saved: ${employee.value}`,
        'Please press Proceed again.',
      );
    } finally {
      isProcessingRef.current = false;
      setIsSaving(false);
    }
  };

  const refreshCounts = () => {
    getUnpushedRecordsCount(
      count => setPendingCounts(count),
      err => setPendingCounts(0),
    );

    getPushedRecordsCount(
      count => setPushedCounts(count),
      err => setPushedCounts(0),
    );
  };

  useEffect(() => {
    refreshCounts();
  }, [employeeList, pendingRecordsVersion]);

  const askCameraPermission = async item => {
    let permission =
      Platform.OS === 'ios'
        ? PERMISSIONS.IOS.CAMERA
        : PERMISSIONS.ANDROID.CAMERA;

    const status = await check(permission);
    logEvent(DiagnosticType.CAMERA_PERMISSION, { status });

    if (status === RESULTS.GRANTED) {
      setShowCameraPopup(true);
      ShowToast('success', 'Camera', 'Camera permission already granted');
    } else {
      const result = await request(permission);
      logEvent(DiagnosticType.CAMERA_PERMISSION, { requested: result });
      if (result === RESULTS.GRANTED) {
        setShowCameraPopup(true);
        ShowToast(
          'success',
          'Camera',
          'Camera permission granted successfully',
        );
      } else if (result === RESULTS.BLOCKED) {
        ShowToast(
          'error',
          'Camera',
          'Camera permission is blocked. Please enable it from settings.',
          openAppSettings(),
        );
      } else {
        ShowToast('error', 'Camera', 'Camera permission not granted');
      }
    }
  };

  const CheckCameraPermission = async item => {
    let permission =
      Platform.OS === 'ios'
        ? PERMISSIONS.IOS.CAMERA
        : PERMISSIONS.ANDROID.CAMERA;

    const status = await check(permission);
    logEvent(DiagnosticType.CAMERA_PERMISSION, { status });

    if (status === RESULTS.GRANTED) {
      setShowCameraPopup(true);
      ShowToast('success', 'Camera', 'Camera permission already granted');
    } else {
      await askCameraPermission(item);
    }
  };

  const openAppSettings = async () => {
    try {
      await openSettings();
    } catch (error) {
      // Fallback in case openSettings() fails on some devices
      Linking.openSettings().catch(() => {
        console.warn('Unable to open app settings');
      });
    }
  };

  const handleItemClick = async item => {
    if (pendingCount !== 0) {
      // PushRecordToServer(false);
    }

    ExecuteSyncRecord();
    await CheckCameraPermission(item);
  };

  const CheckPendingValidation = () => {

    const myHeaders = new Headers();
    myHeaders.append('Authorization', `Bearer ${loginSuccess.access_token}`);

    const requestOptions = {
      method: 'GET',
      headers: myHeaders,
      redirect: 'follow',
    };

    fetch(
      `${ApiConstants.BaseUrl}/geoloc_att/off_att_push/check_sync`,
      requestOptions,
    )
      .then(response => response.json())
      .then(result => {
        if (result.status === 200) {
          const { pending_records } = result;
          if (pending_records.length === 0) {
            SyncEmployeeList();
          } else {
            ShowToast(
              'error',
              'Session Validation',
              'You need to push all your existing sessions before syncing the employee list.',
            );
          }
        } else {
          CheckTokenValidation()
          ShowToast('error', 'Error', 'Oops! Something went wrong.');
        }
      })
      .catch(error => {
        CheckTokenValidation()
        console.error('Error checking pending validation:', error)
      }

      );
  };

  const PushRecordToServer = async loader => {
    console.log('PushRecordToServer');
    if (pendingCount === 0 && loader) {
      ShowToast(
        'error',
        'Pending Records',
        'There are no pending records to push.',
      );
      return;
    }

    try {
      const Data = await getAllAttendanceRecords();

      dispatch(
        EmployeeDataAction.PendingShiftPostToServerAction(
          loginSuccess.access_token,
          Data,
          loader,
        ),
      );
      setTimeout(() => {
        ExecuteSyncRecord();
      }, 5000);
    } catch (err) {
      console.error('Error fetching attendance records:', err);
    }
  };

  useEffect(() => {
    if (pendingShiftPostToServerStatus) {
      ShowToast(
        pendingShiftPostToServerStatus?.type,
        'Shifts Status',
        pendingShiftPostToServerStatus?.status,
      );
    }
  }, [pendingLoader]);
  useEffect(() => {
    if (pendingCount !== 0) {
      PushRecordToServer(false);
    }
  }, [pendingCount]);

  const ExecuteSyncRecord = () => {

    const myHeaders = new Headers();
    myHeaders.append('Authorization', `Bearer ${loginSuccess.access_token}`);

    const requestOptions = {
      method: 'POST',
      headers: myHeaders,
      redirect: 'follow',
    };

    fetch(
      `${ApiConstants.BaseUrl}/geoloc_att/off_att_push/execute_sync`,
      requestOptions,
    )
      .then(response => response.json())
      .then(result => {
        console.log(JSON.stringify(result));
        if (result?.success) {
          ShowToast('success', 'Execute Sync', 'All Records Sync successfully');
        } else {
          ShowToast(
            'error',
            'Execute Sync',
            'All Records not Sync successfully',
          );
        }
      })
      .catch(error => console.error(error));
  };

  useFocusEffect(
    useCallback(() => {
      refreshCounts();
      PushRecordToServer(false);
      ExecuteSyncRecord();

      const subscription = AppState.addEventListener('change', nextAppState => {
        if (
          appState.current.match(/inactive|background/) &&
          nextAppState === 'active'
        ) {
          refreshCounts();
          PushRecordToServer(false);
        }
        appState.current = nextAppState;
      });

      return () => {
        subscription.remove();
      };
    }, []),
  );



  async function GetTakeBranchAttendance() {

    if (!loginSuccess?.user_id || !loginSuccess?.access_token) {
      console.error('GetTakeBranchAttendance: Missing user session, skipping call');
      setAllowAtt(false);
      return false;
    }

    try {
      const isOnline = await checkInternet();
      if (!isOnline) {
        ShowToast(
          'error',
          'Internet Connection',
          'Your device has no or weak internet connection',
        );
        return allowAtt;
      }

      const response = await fetch(
        `${ApiConstants.BaseUrl}/user/${loginSuccess.user_id}/workforce_meta_info`,
        {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${loginSuccess.access_token}`,
          },
        },
      );

      if (!response) {
        throw new Error('No response received from server');
      }

      if (!response.ok) {
        throw new Error(`API Error: ${response.status}`);
      }

      let data;
      try {
        data = await response.json();
      } catch (parseError) {
        throw new Error('Invalid JSON in workforce meta info response');
      }

      if (!data || typeof data !== 'object') {
        throw new Error('Empty or malformed workforce meta info response');
      }

      if (!data.data || typeof data.data !== 'object') {
        throw new Error('workforce meta info response missing "data" object');
      }

      const takeBranchAttendance = data.data.take_branch_attendance;

      if (typeof takeBranchAttendance !== 'boolean') {

        setAllowAtt(false);
        return false;
      }

      setAllowAtt(takeBranchAttendance);
      return takeBranchAttendance;
    } catch (error) {
      CheckTokenValidation()
      console.error('Failed to fetch workforce meta info:', error);
      setAllowAtt(false);
      return false;
    }
  }


  const CheckTokenValidation = () => {
    try {
      const myHeaders = new Headers();
      myHeaders.append('Authorization', `Bearer ${loginSuccess.access_token}`);

      const requestOptions = {
        method: 'GET',
        headers: myHeaders,
        redirect: 'follow',
      };

      fetch(
        `${ApiConstants.BaseUrl}/employee/hit_token`,
        requestOptions,
      )
        .then(async response => {
          const result = await response.json().catch(() => null);
          if (response.status !== 200) {
            logEvent(DiagnosticType.SESSION_CHECK_FAILED, {
              checked_by: 'phone dashboard',
              status: response.status,
            });

            props.logoutPress()

          }
          console.log(response.status, JSON.stringify(result), "I AMERE")
        })
        .catch(error => console.error(error));
    } catch (error) {
      console.log('Logout error:', error.message);
    }
  };


  useFocusEffect(
    useCallback(() => {
      GetTakeBranchAttendance();
    }, [loginSuccess?.user_id, loginSuccess?.access_token]),
  );


  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar
        translucent
        backgroundColor="transparent"
        barStyle={Platform.OS === 'ios' ? 'light-content' : 'light-content'}
      />

      {/* <Button
        title='CLEAN'
        onPress={async () => {

          await clearEmployees();

        }}
      />

      <Button
        title='EMP LIST'
        onPress={async () => {
          console.log("CLICK")
          const employees = await getAllEmployees();
          console.log(JSON.stringify(employees))
        }}
      />


      <Button
        title='REDUX'
        onPress={async () => {
          console.log("CLICK")

          console.log(JSON.stringify(employeeList))
        }}
      /> */}


      <View style={styles.container}>
        <View style={styles.headerContainer}>
          <View style={styles.topRow}>
            <View style={styles.logoContainer}>
              <Image
                style={{
                  height: hp(10),
                  width: wp(10),
                  resizeMode: 'contain',
                  borderRadius: wp(1),
                }}
                source={require('../../Assets/Images/logo.png')}
              />
            </View>

            <View style={styles.welcomeContainer}>
              <View style={styles.welcomeInner}>
                <Paragraph style={styles.welcomeText} text="Welcome," />
                <Paragraph
                  style={styles.branchText}
                  text={String(userInformation?.name)?.slice(0, 15)}
                />
                <Paragraph
                  style={{ fontSize: hp(0.8) }}
                  text={`Version ${DeviceInfo.getVersion()}`}
                />
              </View>
            </View>

            <View style={styles.iconContainer}>
              <TouchableOpacity
                onPress={async () => {
                  const isOnline = await checkInternet();
                  if (!isOnline) {
                    ShowToast(
                      'error',
                      'Internet Connection',
                      'Your device has no or weak internet connection',
                    );
                  } else {
                    if (pendingCount === 0) {
                      CheckPendingValidation();
                    } else {
                      ShowToast(
                        'error',
                        'App Validation',
                        'You need to push all your existing sessions before syncing the employee list.',
                      );
                    }
                  }
                }}
                style={styles.iconButton}
              >
                <MaterialIcons
                  name="sync"
                  size={hp('2.3%')}
                  color={ThemeColors.white}
                />
              </TouchableOpacity>
              <TouchableOpacity
                onPress={props.logoutPress}
                style={styles.iconButton}
              >
                <MaterialIcons
                  name="logout"
                  size={hp('2.3%')}
                  color={ThemeColors.white}
                />
              </TouchableOpacity>
            </View>
          </View>

          {/* <Button
            title='CLICK'
            onPress={GetTakeBranchAttendance}
          /> */}

          <View style={styles.statsRow}>
            <TouchableOpacity
              onPress={props.onPendingPress}
              style={styles.statCard}
            >
              <View style={styles.statLeft}>
                <Paragraph style={styles.statTitle} text={`Pending\nShift`} />
              </View>
              <View style={styles.statRight}>
                <Paragraph style={styles.statValue} text={`${pendingCount}`} />
              </View>
            </TouchableOpacity>

            <View style={styles.statCard}>
              <View style={styles.statLeft}>
                <Paragraph style={styles.statTitle} text={`Today’s\n`} />
              </View>
              <View style={styles.statRight}>
                <Paragraph style={styles.statValue} text={pushedCount} />
              </View>
            </View>
          </View>
        </View>

        <View style={styles.contentSection}>
          <View style={styles.innerContainer}>
            <View style={styles.searchContainer}>
              <TextInput
                value={search}
                onChangeText={text => setSearch(text)}
                placeholder="Search"
                placeholderTextColor={ThemeColors.light}
                style={styles.searchInput}
              />
              <TouchableOpacity style={styles.searchIcon}>
                <IoIcon
                  size={hp('2.2%')}
                  name="search-outline"
                  color={ThemeColors.light}
                />
              </TouchableOpacity>
            </View>

            {loading && (
              <View
                style={{
                  flex: 1,
                  justifyContent: 'center',
                  alignItems: 'center',
                }}
              >
                <ActivityIndicator size={'large'} color={ThemeColors.primary} />
              </View>
            )}
            {!loading && (
              <ScrollView
                showsVerticalScrollIndicator={false}
                contentContainerStyle={styles.scrollContent}
              >
                {employeeList.map((item, index) => {
                  if (
                    String(item?.name).trim().toUpperCase().includes(search)
                  ) {
                    return (
                      <EmployeeTile
                        allowAtt={allowAtt}
                        onItemClick={async () => {

                          // A new object for every popup, so a late save or photo can tell
                          // that its own popup is gone.
                          selectedEmployeeRef.current = { ...item };
                          setImageString(null);
                          handleItemClick(item);
                        }}
                        key={index.toString()}
                        items={item}
                      />
                    );
                  }
                })}
              </ScrollView>
            )}
          </View>

          <TouchableOpacity
            onPress={async () => {
              const isOnline = await checkInternet();
              if (!isOnline) {
                ShowToast(
                  'error',
                  'Internet Connection',
                  'Your device has no or weak internet connection',
                );
              } else {
                PushRecordToServer(true);
              }
            }}
            style={styles.bottomBar}
          >
            <MaterialIcons
              name="fact-check"
              color={ThemeColors.secondary}
              size={hp('3%')}
            />
            <Paragraph
              style={styles.bottomBarText}
              text="Push Records to the server"
            />
          </TouchableOpacity>
        </View>
      </View>
      <CameraPopupPortrail
        loading={isSaving}
        onProceed={ProceedHandler}
        visible={showCameraPopup}
        imageHave={imageString}
        onCapture={capturePhoto}
        onRetake={() => setImageString(null)}
        onClose={() => {
          selectedEmployeeRef.current = null;
          setImageString(null);
          setTimeout(() => setShowCameraPopup(false), 300);
        }}
      >
        <View
          style={{
            width: '100%',
            alignItems: 'center',
            justifyContent: 'center',
            flex: 1,
          }}
        >
          {imageString ? (
            <Image
              style={{
                width: '90%',
                aspectRatio: 3 / 4,
                borderRadius: 10,
                resizeMode: 'contain',
              }}
              source={{ uri: `data:image/jpeg;base64,${imageString}` }}
            />
          ) : (
            <View
              style={{
                width: '90%',
                aspectRatio: 3 / 4,
                borderRadius: 10,
                overflow: 'hidden', // Prevents camera overflow
                justifyContent: 'center',
                alignItems: 'center',
              }}
            >
              <Camera
                ref={camera}
                style={{ width: '100%', height: '100%' }}
                device={deviceFront}
                isActive={showCameraPopup}
                photo={true}
                onError={error =>
                  logEvent(DiagnosticType.CAMERA_ERROR, { error })
                }
              />
            </View>
          )}
        </View>
      </CameraPopupPortrail>
      <PushRecordsToServerModal visible={pendingLoader} />
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: ThemeColors.primary,
    paddingTop: Platform.OS === 'android' ? StatusBar.currentHeight : 0,
  },
  container: {
    flex: 1,
  },
  headerContainer: {
    height: hp('20%'),
    width: wp('100%'),
  },
  topRow: {
    height: '50%',
    width: '100%',
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
  },
  logoContainer: {
    width: '20%',
    justifyContent: 'center',
    alignItems: 'center',
  },
  logoImage: {
    height: hp('15%'),
    width: wp('15%'),
    resizeMode: 'center',
  },
  welcomeContainer: {
    width: '60%',
    justifyContent: 'center',
    alignItems: 'center',
  },
  welcomeInner: {
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: hp('2%'),
  },
  welcomeText: {
    fontSize: hp('1.7%'),
  },
  branchText: {
    fontSize: hp('2%'),
    fontWeight: 'bold',
  },
  iconContainer: {
    width: '20%',
    justifyContent: 'center',
    alignItems: 'center',
    flexDirection: 'row',
  },
  iconButton: {
    padding: hp('0.5%'),
  },
  statsRow: {
    height: '50%',
    width: '100%',
    flexDirection: 'row',
    paddingHorizontal: wp('5%'),
    justifyContent: 'space-between',
  },
  statCard: {
    height: hp('8%'),
    width: wp('42%'),
    borderRadius: hp('1%'),
    borderWidth: 1,
    borderColor: ThemeColors.secondary,
    padding: hp('1%'),
    justifyContent: 'space-between',
  },
  statLeft: {
    alignSelf: 'flex-start',
  },
  statRight: {
    alignSelf: 'flex-end',
  },
  statTitle: {
    fontWeight: 'bold',
    color: ThemeColors.secondary,
    fontSize: hp('2%'),
  },
  statValue: {
    color: ThemeColors.secondary,
    fontWeight: 'bold',
    fontSize: hp('2%'),
    bottom: hp('2%'),
  },
  contentSection: {
    flex: 1,
    backgroundColor: ThemeColors.secondary,
    borderTopRightRadius: hp('4%'),
    borderTopLeftRadius: hp('4%'),
    justifyContent: 'center',
    alignItems: 'center',
    paddingTop: hp('2%'),
    paddingBottom: Platform.OS === 'android' ? hp('4.5%') : hp('1%'),
  },
  innerContainer: {
    height: '85%',
    width: '90%',
  },
  searchContainer: {
    height: hp('5%'),
    width: '100%',
    backgroundColor: 'white',
    borderRadius: hp('1%'),
    borderColor: ThemeColors.light,
    borderWidth: hp('0.08%'),
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: hp('1.5%'),
  },
  searchInput: {
    flex: 1,
    color: ThemeColors.black,
    fontSize: hp('1.6%'),
  },
  searchIcon: {
    justifyContent: 'center',
    alignItems: 'center',
    paddingLeft: hp('0.5%'),
  },
  scrollContent: {
    paddingVertical: hp('1%'),
  },
  bottomBar: {
    height: hp('5%'),
    width: '90%',
    backgroundColor: ThemeColors.primary,
    borderRadius: hp('1%'),
    marginTop: hp('2%'),
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
  },
  bottomBarText: {
    marginLeft: hp('1%'),
    fontWeight: '600',
    color: ThemeColors.white,
    fontSize: hp('1.7%'),
  },
});

export default DashboardPortrait;
