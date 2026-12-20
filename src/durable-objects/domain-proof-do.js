import { domainProofError as error, NO_STORE } from '../services/domain-proof-response.js';

/** Store one short-lived proof for an origin. Cleanup cannot delete a newer publication. */
export class DomainProofDO {
  constructor(ctx) { this.storage = ctx.storage; }

  async fetch(request) {
    const next = request.method === 'PUT' ? await request.json() : null;
    return this.storage.transaction(async tx => {
      const now = Date.now();
      const current = await tx.get('proof');
      const active = current && current.expires_at * 1000 > now;
      if (next) {
        if (next.expires_at * 1000 <= now) return error('invalid_domain_proof', 'The proof has expired', 400);
        await tx.put('proof', next);
        await tx.setAlarm(next.expires_at * 1000);
        return this.response(next);
      }
      if (request.method === 'DELETE') {
        if (active && request.headers.get('If-Match') !== `"${current.challenge}"`) {
          return error('proof_changed', 'The published proof has changed', 412);
        }
        await tx.delete('proof');
        await tx.deleteAlarm();
        return new Response(null, { status: 204, headers: NO_STORE });
      }
      return active ? this.response(current) : error('not_found', 'No active domain proof', 404);
    });
  }

  async alarm() {
    await this.storage.transaction(async tx => {
      const current = await tx.get('proof');
      if (!current) return;
      const expires = current.expires_at * 1000;
      if (expires <= Date.now()) await tx.delete('proof');
      else await tx.setAlarm(expires);
    });
  }

  response(document) {
    return Response.json(document, { headers: { ...NO_STORE, ETag: `"${document.challenge}"` } });
  }
}
