import { readJson } from '../utils/errors.js';
import { doRpc } from '../rpc/rpc-client.js';
import { removeProseAccess } from './prose-access.js';

const free = { quote_microdollars: 0, cost_microdollars: 0 };

/**
 * GET /api/account/export and DELETE /api/account (account sessions only; deleting is refused
 * to agent browsers). Both are free. Deleting needs `{ "confirm": "delete" }`, an empty balance
 * and no running work; it then releases the devicebasedauth.org link claim (DBA B11 J8).
 */
export async function accountLifecycle(route, request, env, auth) {
  if (route.handler === 'account-export') return { ...await doRpc(env, 'ACCOUNTS', auth.account, 'export-account'), cost_microdollars: 0 };
  if (new URL(request.url).searchParams.get('dry_run') === '1') return free;
  const body = await readJson(request);
  const result = await doRpc(env, 'ACCOUNTS', auth.account, 'close-account', { confirm: body.confirm });
  if (result.previous_dba_account) await doRpc(env, 'DBA_LINKS', result.previous_dba_account, 'release', { account: auth.account });
  await removeProseAccess(env, auth.account);
  const { previous_dba_account: _previous, ...closed } = result;
  return { ...closed, cost_microdollars: 0 };
}
