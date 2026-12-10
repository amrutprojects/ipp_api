import type { Api } from '../../http/api';
import { cmsApi, landingApi } from './cms.routes';
import { headersApi } from './headers';

/* The public landing page and what the panel edits of it (Manage → CMS). */
export const cmsApis: Api[] = [landingApi, cmsApi, headersApi];
