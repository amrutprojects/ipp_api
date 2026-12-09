import { Api } from '../../http/api';
import { panelOf } from '../../http/auth';
import { ok } from '../../http/respond';
import { by } from './common.service';
import { centreParams, centreTechnologiesBody } from './technologies.schemas';
import { technologiesService } from './technologies.service';

/*
 * Technologies → which ones of the Technology master each centre offers: a student who picks the centre in the form chooses
 * from these. Centre-wise: a user sees and changes only their centres (another centre is answered 404).
 */
export const technologiesApi = new Api('Masters: technologies');
const CENTRE = 'CentreTechnologies { centre_id, centre, centre_code, district, all, codes }';
const NOT_FOUND = 'Centre not found';

technologiesApi.get(
  '/manage/technologies/centres',
  {
    auth: 'panel',
    can: 'technologies.view',
    summary: "The user's centres that are not deleted, with the technologies each offers (all = every active one)",
    returns: `${CENTRE}[]`,
  },
  async ({ res }) => ok(res, await technologiesService.list(panelOf(res).centres)),
);

technologiesApi.put(
  '/manage/technologies/centres/:centreId',
  {
    auth: 'panel',
    can: 'technologies.edit',
    scope: { centre: 'centreId' },
    summary: 'Replaces the technologies a centre offers (none = all)',
    returns: CENTRE,
    params: centreParams,
    notFound: NOT_FOUND,
    body: centreTechnologiesBody,
  },
  async (c) => ok(c.res, await technologiesService.save(by(c), c.params.centreId, c.body), 'Saved'),
);
