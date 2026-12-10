import type { Api } from '../../http/api';
import { activityApi } from './activity.routes';
import { approvalApi } from './approval.routes';
import { batchesApi } from './batches.routes';
import { correctionsApi } from './corrections.routes';
import { dashboardApi } from './dashboard.routes';
import { filesApi } from './files.routes';
import { followUpsApi } from './follow-ups.routes';
import { historyApi } from './history.routes';
import { linkPanelApi } from './link.routes';
import { officerApi } from '../officer';
import { centreFormApi } from './centre-form.routes';
import { returnsApi } from './returns.routes';
import { rolesApi } from './roles.routes';
import { settingsApi } from './settings.routes';
import { studentsApi } from './students.routes';
import { usersApi } from './users.routes';

/*
 * The panel (/manage): its sign-in, users, roles and activity, the students, their approval, batches, the settings and the
 * connection to Sarthi.
 */
export const panelApis: Api[] = [
  usersApi,
  rolesApi,
  activityApi,
  studentsApi,
  dashboardApi,
  approvalApi,
  returnsApi,
  historyApi,
  correctionsApi,
  filesApi,
  followUpsApi,
  batchesApi,
  settingsApi,
  linkPanelApi,
  officerApi,
  centreFormApi,
];
