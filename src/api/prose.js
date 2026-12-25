import { ApiError, assert, readJson } from '../utils/errors.js';
import { doRpc } from '../rpc/rpc-client.js';
import { callProse, proseQuote } from '../services/llm.js';
import { cron, explainCron } from '../services/cron.js';
import { proseBroker, proseCredential } from './prose-access.js';
import { digest } from '../utils/crypto.js';
import { retainedRuns } from './reporting.js';
import { projection } from '../services/reporting.js';
import { compareRuns } from '../services/run-pagination.js';
import { jobDefinition, normalize } from '../services/definitions.js';
import { syncJobsBestEffort } from './job-sync.js';

// Review the same frozen definitions the model saw, including normalized defaults.
// Apply still checks the snapshot hash; a later edit cannot silently change this diff.
function proposalDiff(config, operations) {
  const definitions = Object.fromEntries(['variables', 'actions', 'jobs'].map(kind => [kind, { ...config[kind] }]));
  return operations.map(({ kind, name, delete: deleting, value }) => {
    const exists = Object.hasOwn(definitions[kind], name);
    const current = exists ? definitions[kind][name] : null;
    const before = kind === 'jobs' && current ? jobDefinition(current) : current;
    const after = deleting ? null : normalize(kind, value);
    if (deleting) delete definitions[kind][name];
    else definitions[kind][name] = after;
    return { kind, name, operation: deleting ? 'delete' : exists ? 'update' : 'create', before, after };
  });
}

function replayDuplicateProse(started) {
  if (started.response?.failed) {
    throw new ApiError(started.response.failure_status || 502, started.response.code, started.response.error, {
      cost_microdollars: started.response.cost_microdollars
    });
  }
  assert(
    started.response,
    'request_in_progress',
    'Request already started; retry later or inspect transactions',
    409
  );
  return started.response;
}

function makeProseTools(env, account, config) {
  // Reuse the history the model saw: retention or newer runs must not invalidate
  // a citation while it is answering. Repeated tools also avoid another fanout.
  let runs;
  let forecast;
  const readRuns = () => (runs ||= retainedRuns(env, account, config).then(items => items.sort(compareRuns)));
  const readTool = async name => {
    if (name === 'list_jobs') return config.jobs;
    if (name === 'recent_runs') return (await readRuns()).slice(0, 10);
    return (forecast ||= Promise.all([
      doRpc(env, 'ACCOUNTS', account, 'account'),
      doRpc(env, 'ACCOUNTS', account, 'activity')
    ]).then(([balance, activity]) => projection(config, balance, activity.counts)));
  };
  return { readRuns, readTool };
}

async function normalizeProseValue(mode, value, { input, config, env, account, id, base_hash, readRuns }) {
  if (mode === 'to-cron') {
    assert(
      Number.isFinite(value.confidence) &&
        value.confidence >= 0 &&
        value.confidence <= 1 &&
        Array.isArray(value.alternatives) &&
        value.alternatives.every(v => typeof v === 'string'),
      'invalid_prose_response',
      'Invalid cron response',
      502
    );
    const { confidence, alternatives } = value;
    return { confidence, alternatives, ...explainCron(value.cron, input.timezone) };
  }
  if (mode === 'ask') {
    assert(typeof value.answer === 'string' && Array.isArray(value.citations), 'invalid_prose_response', 'Invalid answer', 502);
    const allowed = new Set(Object.keys(config.jobs));
    if (value.citations.some(c => !allowed.has(c))) {
      for (const run of await readRuns()) allowed.add(run.id);
    }
    assert(value.citations.every(c => allowed.has(c)), 'invalid_citation', 'Model cited an unknown job or run', 502);
    return { answer: value.answer, citations: value.citations };
  }
  assert(
    Array.isArray(value.operations) && typeof value.explanation === 'string',
    'invalid_proposal',
    'Invalid change proposal',
    502
  );
  const operations = value.operations.map(op => {
    assert(['variables', 'actions', 'jobs'].includes(op.kind), 'invalid_proposal', 'Unsupported proposed change');
    return { kind: op.kind, name: op.name, delete: op.delete, value: op.delete ? undefined : JSON.parse(op.value_json) };
  });
  const proposal = await doRpc(env, 'ACCOUNTS', account, 'save-proposal', {
    id,
    operations,
    base_hash,
    explanation: value.explanation
  });
  return { ...proposal, explanation: value.explanation, diff: proposalDiff(config, operations) };
}

function proseFailureResponse(error, quote) {
  // Cronly's own work (the hold, account reads, signing) is done once the call starts; a refusal
  // of prose access or of the model call by devicebasedauth.org costs nothing.
  const failure = error instanceof ApiError ? error : new ApiError(502, 'invalid_prose_response', 'Invalid prose provider response');
  const free = ['prose_access_refused', 'prose_broker_refused'].includes(failure.code);
  return {
    failed: true,
    failure_status: failure.status,
    error: failure.message,
    code: failure.code,
    ...(failure.details?.dba_code ? { dba_code: failure.details.dba_code } : {}),
    cost_microdollars: free ? 0 : quote
  };
}

/** Reserve the whole conversation before a provider call; retries never repeat a billed call. */
export async function prose(route, request, env, auth) {
  const mode = route.params.mode;
  assert(['to-cron', 'ask', 'change'].includes(mode), 'not_found', 'Unknown prose endpoint', 404);
  const input = await readJson(request, 8192);
  assert(
    typeof input.text === 'string' && input.text.length > 0 && input.text.length <= 4096,
    'invalid_text',
    'Text must be 1–4096 characters'
  );
  // Time-zone errors are caller mistakes and must fail before a paid model call.
  if (mode === 'to-cron') cron('* * * * *', input.timezone);
  if (new URL(request.url).searchParams.get('dry_run') === '1') {
    return { quote_microdollars: proseQuote(mode), cost_microdollars: 0 };
  }
  // Prose runs through DBA's broker with the account's approved prose access; without it, refuse before any hold.
  const access = await proseCredential(env, auth.account);
  const id = `prose:${auth.key_id || 'session'}:${request.headers.get('Idempotency-Key') || crypto.randomUUID()}`;
  const started = await doRpc(env, 'ACCOUNTS', auth.account, 'begin-prose', {
    id,
    mode,
    request_hash: await digest(JSON.stringify({ mode, input })),
    key_id: auth.key_id
  });
  if (started.duplicate) return replayDuplicateProse(started);
  const { config, base_hash, amount: quote } = started;
  const { readRuns, readTool } = makeProseTools(env, auth.account, config);
  let response;
  try {
    const modelInput =
      mode === 'change'
        ? { ...input, jobs: config.jobs, actions: Object.keys(config.actions), variables: config.variables }
        : input;
    const result = await callProse(mode, modelInput, readTool, proseBroker(env, auth.account, access));
    const value = await normalizeProseValue(mode, result.value, {
      input,
      config,
      env,
      account: auth.account,
      id,
      base_hash,
      readRuns
    });
    response = {
      ...value,
      quote_microdollars: mode === 'change' ? value.quote_microdollars : quote,
      maximum_prose_microdollars: quote,
      dba_cost_microdollars: result.dba_cost_microdollars,
      cost_microdollars: quote
    };
  } catch (error) {
    response = proseFailureResponse(error, quote);
  }
  // Finalization failures must not reinterpret a successful provider result. Its
  // transaction may have committed even when the acknowledgement was lost.
  const saved = await doRpc(env, 'ACCOUNTS', auth.account, 'finish-prose', {
    id,
    actual: response.cost_microdollars,
    response
  });
  if (saved.failed) {
    throw new ApiError(saved.failure_status || 502, saved.code, saved.error, {
      cost_microdollars: saved.cost_microdollars,
      ...(saved.dba_code ? { dba_code: saved.dba_code } : {})
    });
  }
  return saved;
}

/** Applying a proposal is a separate billed transaction against its original config revision. */
export async function applyProposal(route, request, env, auth) {
  const input = await readJson(request);
  const dry_run = new URL(request.url).searchParams.get('dry_run') === '1';
  const result = await doRpc(env, 'ACCOUNTS', auth.account, 'apply-proposal', {
    id: route.params.id,
    account: auth.account,
    key_id: auth.key_id,
    via: auth.via,
    expected_quote: input.quote_microdollars,
    dry_run
  });
  if (!dry_run) await syncJobsBestEffort(env, auth.account);
  return result;
}
