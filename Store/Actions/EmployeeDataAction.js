import ApiConstants from '../../Constants/ApiConstants';
import { insertEmployeeList, getAllEmployees } from '../../DB/EmployeeList';

import {
  EmployeeListDataActionConst,
  PendingShiftPostToServerActionConst,
} from '../Constants/EmployeeDataConst';
import { clearPendingAttendanceRecords } from '../../DB/EmployeePendingShift';
import { insertPushedAttendanceRecord } from '../../DB/EmployeePushedShifts';
import { DiagnosticType, logEvent } from '../../Diagnostics';

export const GetAllEmployeeFromLocalDB = () => {
  return async dispatch => {
    try {
      const employees = await getAllEmployees();
      if (employees.length > 0) {
        dispatch({
          type: EmployeeListDataActionConst.GET_EMPLOYEE_LIST_SUCC,
          data: employees,
        });
      } else {
        dispatch({
          type: EmployeeListDataActionConst.GET_EMPLOYEE_LIST_FAIL,
          message: 'There is no data to sync',
        });
      }
    } catch (error) {
      console.log('Error loading employees from local DB:', error.message);
    }
  };
};

export const EmployeeListDataAction = token => {
  return async dispatch => {
    try {
      dispatch({ type: EmployeeListDataActionConst.GET_EMPLOYEE_LIST_RED });
      await dispatch(GetAllEmployeeFromLocalDB());

      const myHeaders = new Headers();
      myHeaders.append('Authorization', `Bearer ${token}`);
      const response = await fetch(
        `${ApiConstants.BaseUrl}/user/fetch_subordinates?db=${ApiConstants.DatabaseName}`,
        { method: 'GET', headers: myHeaders, redirect: 'follow' },
      );

      const result = await response.json();

      if (result.status === 200 && Array.isArray(result?.sub_employees)) {
        let list = result.sub_employees;
        for (let i = 0; i < list.length; i++) {
          if (list[i].is_geosess_active) {
            list[i]['checkIn'] = 1;
          } else {
            list[i]['checkIn'] = 0;
          }
        }

        insertEmployeeList(list);
        await dispatch(GetAllEmployeeFromLocalDB());
      } else {
        dispatch({
          type: EmployeeListDataActionConst.GET_EMPLOYEE_LIST_FAIL,
          message: 'Unable to fetch employee list. Please try again later.',
        });
      }
    } catch (error) {
      console.log('Error fetching employee list:', error);
      dispatch({
        type: EmployeeListDataActionConst.GET_EMPLOYEE_LIST_FAIL,
        message:
          'Something went wrong while loading employees. Please check your connection.',
      });
    }
  };
};

export const PendingShiftPostToServerAction = (token, data, loader) => {
  return async dispatch => {
    const push = {
      started_by: loader ? 'user' : 'app',
      count: data?.length,
      sequences: data?.map(record => record.last_sync_seq),
    };
    logEvent(DiagnosticType.PUSH_STARTED, push);
    try {
      if (loader) {
        dispatch({
          type: PendingShiftPostToServerActionConst.PENDING_SHIFT_POST_REQ,
        });
      }

      const response = await fetch(
        `${ApiConstants.BaseUrl}/geoloc_att/push_offline_attendance_new`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ off_att_vals: data }),
        },
      );

      const result = await response.json();

      if (result?.record_id) {
        logEvent(DiagnosticType.PUSH_SUCCESS, {
          ...push,
          record_id: result.record_id,
        });
        dispatch({
          type: PendingShiftPostToServerActionConst.PENDING_SHIFT_POST_SUCC,
          status: {
            type: 'success',
            status:
              'All your pending records have been pushed to the server successfully.',
          },
        });

        for (const record of data) {
          await insertPushedAttendanceRecord(record);
        }

        await clearPendingAttendanceRecords(
          // More deleted than sent means attendance was lost.
          deleted =>
            logEvent(DiagnosticType.PENDING_RECORDS_DELETED, {
              sent: data.length,
              deleted: deleted?.rowsAffected,
            }),
          error =>
            logEvent(DiagnosticType.PENDING_RECORDS_DELETED, { error }),
        );
      } else {
        logEvent(DiagnosticType.PUSH_FAILED, {
          ...push,
          status: response.status,
          response: result,
        });
        dispatch({
          type: PendingShiftPostToServerActionConst.PENDING_SHIFT_POST_FAIL,
          status: {
            type: 'error',
            status:
              'Something went wrong while pushing records. Please try again later.',
          },
        });
      }
    } catch (error) {
      logEvent(DiagnosticType.PUSH_FAILED, { ...push, error });
      dispatch({
        type: PendingShiftPostToServerActionConst.PENDING_SHIFT_POST_FAIL,
        status: {
          type: 'error',
          status: 'Something went wrong. Please try again later.',
        },
      });
    }
  };
};
