import { doRpc } from '../rpc/rpc-client.js';
import { assert } from '../utils/errors.js';
import { jobRedirectUrl } from '../services/job-transport.js';

/** Separate from context.secret: customer JavaScript never receives broker credentials/proofs. */
export function jobHttpSigner(env, context, redactions) {
  let nonce = null;
  let index = 0;
  return {
    nonce(value) { nonce = value; },
    redirect(location, current) { return jobRedirectUrl(env, current, location); },
    async sign(request) {
      const signed = await doRpc(env, 'ACCOUNTS', context.account.id, 'job-dba-proof', {
        name: context.job.name,
        id: context.run.id,
        method: request.method,
        url: request.url,
        nonce
      });
      const link = await doRpc(env, 'DBA_LINKS', signed.dba_account, 'get');
      const watch = await doRpc(env, 'DBA_REVOCATIONS', 'global', 'watch-status', { cid: signed.cid, account: context.account.id, name: context.job.name });
      assert(link.account === context.account.id && watch.active && !watch.revoked, 'job_access_unavailable', 'Job access was unlinked or revoked', 409);
      // Dots cannot occur in customer secret names, so broker labels cannot overwrite one.
      redactions['dba.credential'] = signed.credential;
      redactions[`dba.proof.${index++}`] = signed.proof;
      const headers = new Headers(request.headers);
      headers.set('Authorization', `DBA ${signed.credential}`);
      headers.set('DPoP', signed.proof);
      return new Request(signed.url, { method: request.method, headers, body: request.body, duplex: 'half' });
    }
  };
}
