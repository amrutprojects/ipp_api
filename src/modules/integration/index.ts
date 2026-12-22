import type { Api } from '../../http/api';
import { invoicingApi } from './invoicing.routes';

/* What other systems read from IPP, each with its own key (never a person's session). */
export const integrationApis: Api[] = [invoicingApi];
