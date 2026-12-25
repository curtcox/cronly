import { boundLog } from './logs.js';
import { doRpc } from '../rpc/rpc-client.js';
import { decryptSecret } from '../services/secrets.js';
import { costBraked } from '../services/cost-brake.js';
import { executeHttp } from './http.js';
import { runFailure } from './run-failure.js';
/** Claim a prepaid run once; queue redelivery may retry reporting but never the external call. */
export async function consume(message, env, ctx) {
  const { account, name, id } = message.body;
  let execution;
  try {
    execution = await doRpc(env, 'ACCOUNTS', account, 'claim-run', { id });
  } catch (error) {
    if (error.code === 'expired_run') {
      // Settlement can remove the hold before outcome publication/cleanup finishes.
      await doRpc(env, 'JOBS', `${account}:${name}`, 'recover-result', { id });
      message.ack();
      return;
    }
    throw error;
  }
  if (execution.duplicate) {
    await doRpc(env, 'JOBS', `${account}:${name}`, 'recover-result', { id });
    message.ack();
    return;
  }
  let result;
  try {
    if (await costBraked(env)) {
      result = { status: 'failure', error: 'Paused by cost safety brake', error_code: 'cost_brake', charge_microdollars: 0 };
    } else {
      const secrets = {};
      for (const [name, record] of Object.entries(execution.secrets)) secrets[name] = await decryptSecret(env, account, name, record);
      const context = {
        var: execution.vars,
        secret: secrets,
        input: execution.input,
        run: { id, scheduled_at: execution.scheduled_at, trigger: execution.trigger },
        job: { name },
        account: { id: account }
      };
      if (execution.action.type === 'javascript') {
        const { executeJavaScript } = await import('./javascript.js');
        result = await executeJavaScript(execution, context, env, ctx, secrets);
      } else if (execution.action.type === 'agent_session') {
        const { executeAgentSession } = await import('./agent-session.js');
        result = await executeAgentSession(execution, context, env, secrets);
      } else if (['github', 'microsoft', 'google'].includes(execution.action.type)) {
        const { executeProvider } = await import('./provider.js');
        result = await executeProvider(execution, context, env, secrets);
      } else if (execution.action.type === 'ai') {
        const { executeAi } = await import('./ai.js');
        result = await executeAi(execution, context, env, secrets);
      } else result = await executeHttp(execution, context, env, secrets);
    }
  } catch (error) { result = { status: 'failure', ...runFailure(error), ...error.cpu }; }
  // Store the outcome before acknowledging. On reporting failure, the hold still bounds cost.
  await doRpc(env, 'JOBS', `${account}:${name}`, 'result', { id, result: boundLog(result) });
  message.ack();
}
