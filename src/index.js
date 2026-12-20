import { respond } from './api/respond.js';
import { withDbaCors } from './auth/dba-cors.js';
import { consume } from './executor/consumer.js';
import { consumeJobMaintenance } from './executor/job-maintenance.js';
import { deliverSiteEvent } from './executor/site-event-delivery.js';
import { runCostMonitor } from './services/cost-monitor.js';

export { API_ROUTES, matchRoute } from './api/routes.js';
export { DomainProofDO } from './durable-objects/domain-proof-do.js';
export { SafetyDO } from './durable-objects/safety-do.js';
export { AccountDO } from './durable-objects/account-do.js';
export { JobDO } from './durable-objects/job-do.js';
export { DbaLinkDO } from './durable-objects/dba-link-do.js';
export { DbaRevocationsDO } from './durable-objects/dba-revocations-do.js';
export { ReplayCacheDO as DbaReplayCacheDO } from './vendor/devicebasedauth/replay-do.js';

const worker = {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runCostMonitor(env));
  },

  async queue(batch, env, ctx) {
    for (const message of batch.messages) {
      try {
        const kind = message.body.kind;
        if (kind === 'job-maintenance') await consumeJobMaintenance(message, env);
        else if (kind === 'site-event') await deliverSiteEvent(message, env);
        else await consume(message, env, ctx);
      } catch (error) {
        console.error('Queue operation failed', error.code || 'internal_error');
        message.retry();
      }
    }
  },

  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    return withDbaCors(request, path, await worker.respond(request, env, path));
  },

  respond(request, env, path) {
    return respond(request, env, path, worker.fetch);
  }
};

export default worker;
