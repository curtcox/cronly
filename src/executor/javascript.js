import { assert, readJson } from '../utils/errors.js';
import { signToken } from '../utils/crypto.js';
import { measuredCpuTime, runUrl } from './cpu-time.js';
import { redact } from '../services/secrets.js';
import { javascriptVersion, REDACTION_MODULE, SANDBOX_WRAPPER } from '../services/javascript-package.js';

/** Use a content-addressed isolate, enforced limits and zero native network access. */
export async function executeJavaScript(execution, context, env, ctx, secrets) {
  assert(env.LOADER && ctx?.exports?.OutboundGateway && ctx.exports.CpuTail, 'sandbox_unavailable', 'Sandbox is not configured', 503);
  const action = execution.action;
  const version = await javascriptVersion(action);
  const props = { account: context.account.id };
  const gateway = ctx.exports.OutboundGateway({ props });
  const tail = ctx.exports.CpuTail({ props });
  const sandbox = env.LOADER.get(`${context.account.id}:${version}`, async () => ({
    compatibilityDate: '2026-10-30',
    compatibilityFlags: ['no_nodejs_compat', 'no_nodejs_compat_v2', 'nodejs_als', 'disallow_importable_env'],
    mainModule: 'wrapper.js',
    modules: {
      'wrapper.js': SANDBOX_WRAPPER,
      'redaction.js': REDACTION_MODULE,
      'user.js': action.source
    },
    env: { GATEWAY: gateway }, globalOutbound: null, limits: { cpuMs: action.cpu_ms, subRequests: action.subrequests + 1 }, tails: [tail]
  }));
  const capability = await signToken('eg_', { account: context.account.id, id: context.run.id }, env.TOKEN_SIGNING_KEY);
  const request = new Request(runUrl(context.run.id), {
    method: 'POST',
    body: JSON.stringify({
      capability,
      context: {
        vars: execution.vars,
        secrets,
        run: context.run,
        input: execution.input,
        job: context.job,
        account: context.account
      }
    }),
    signal: AbortSignal.timeout(60000)
  });
  const entrypoint = sandbox.getEntrypoint(null, { limits: { cpuMs: action.cpu_ms, subRequests: action.subrequests + 1 } });
  const started = Date.now();
  const cpuTime = () => measuredCpuTime(env, context.account.id, context.run.id, started);
  let response;
  let output;
  try {
    response = await entrypoint.fetch(request);
    output = await readJson(response, 131072);
    assert(['success', 'failure'].includes(output.status), 'invalid_sandbox_result', 'Invalid sandbox result', 502);
  } catch (error) {
    // A run Cloudflare stopped still used CPU time, which settlement charges. Code that does not parse
    // never runs, so no time is reported for it. Code that throws a SyntaxError itself does get a report.
    const unparsed = !response && /SyntaxError/.test(`${error.name}: ${error.message}`);
    const cpu = await cpuTime();
    throw Object.assign(error, { cpu: unparsed && cpu.cpu_estimated ? { cpu_ms: 0 } : cpu });
  }
  const cpu = await cpuTime();
  return {
    status: output.status,
    error: output.error ? 'JavaScript action failed' : undefined,
    return_value: redact(String(output.value_text || ''), secrets).slice(0, 8000),
    console: redact(String(output.console || ''), secrets).slice(0, 8000),
    cpu_limit_ms: action.cpu_ms,
    ...cpu,
    subrequest_limit: action.subrequests
  };
}
