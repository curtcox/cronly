import { doRpc } from '../rpc/rpc-client.js';
import { assert } from '../utils/errors.js';
import { upcoming, projection, filterRuns } from '../services/reporting.js';
import { JOB_PREFIX, visibleJobs } from '../services/job-patterns.js';
import { runResult } from '../services/run-result.js';

/** Merge per-job histories within account bounds; job names are never trusted as account IDs. */
export async function retainedRuns(env, account, _config, options = {}) {
  const names =
    options.names || (options.job ? [options.job] : (await doRpc(env, 'ACCOUNTS', account, 'read-plan')).names);
  const results = await Promise.all(
    names.slice(0, 100).map(name =>
      doRpc(env, 'JOBS', `${account}:${name}`, 'runs', {
        summary: true,
        limit: options.job ? 100 : 20,
        status: options.status,
        from: options.from,
        to: options.to,
        before: options.before
      })
    )
  );
  return results.flatMap(result => result.items);
}

async function costsReport(env, auth, params) {
  const group = params.get('group') || 'day';
  assert(['day', 'job', 'action'].includes(group), 'invalid_group', 'Invalid cost grouping');
  const metrics = await doRpc(env, 'ACCOUNTS', auth.account, 'costs', {
    from: params.get('from'),
    to: params.get('to')
  });
  const buckets = Object.create(null);
  for (const metric of metrics.items) {
    const values = group === 'day' ? { [metric.period]: metric.spent_microdollars } : metric[`by_${group}`] || {};
    for (const [name, amount] of Object.entries(values)) buckets[name] = (buckets[name] || 0) + amount;
  }
  return {
    group,
    from: metrics.from,
    to: metrics.to,
    items: Object.entries(buckets).map(([name, cost_microdollars]) => ({ name, cost_microdollars })),
    total_microdollars: Object.values(buckets).reduce((sum, amount) => sum + amount, 0)
  };
}

async function runsReport(env, auth, config, params) {
  const options = {
    job: params.get('job'),
    names: auth.read_names,
    status: params.get('status'),
    from: params.get('from') ? Date.parse(params.get('from')) : undefined,
    to: params.get('to') ? Date.parse(params.get('to')) : undefined,
    before: params.get('before') ? Number(params.get('before')) : undefined,
    cursor: params.get('cursor')
  };
  assert(options.job || options.cursor === null, 'invalid_cursor', 'Filter by job to page retained runs');
  const prefix = params.get('prefix');
  assert(
    options.job || prefix === null || JOB_PREFIX.test(prefix),
    'invalid_prefix',
    'prefix must be 1–64 lowercase letters, numbers or hyphens'
  );
  if (options.job) {
    assert(/^(?:_test:)?[a-z0-9-]{1,64}$/.test(options.job), 'invalid_name', 'Invalid job filter');
    const index = await doRpc(env, 'ACCOUNTS', auth.account, 'get', { key: `job-index:${options.job}` });
    assert(index.name, 'not_found', 'Job history not found', 404);
    const page = await doRpc(env, 'JOBS', `${auth.account}:${options.job}`, 'runs', {
      ...options,
      summary: false,
      limit: 100
    });
    return { ...page, items: filterRuns(page.items, params), summary: false };
  }
  // Metered reads already chose their names; both are narrowed to `?prefix=` and to the jobs a
  // resource-scoped grant may see (`auth.job_patterns`, set in src/auth/dba-online.js).
  const names = visibleJobs(
    auth.read_names || (await doRpc(env, 'ACCOUNTS', auth.account, 'read-plan')).names,
    { prefix, patterns: auth.job_patterns }
  );
  const items = filterRuns(await retainedRuns(env, auth.account, config, { ...options, names }), params).slice(0, 20);
  return {
    items,
    summary: true,
    note: 'Latest 20 matching summaries across the 100 most recently run jobs. Filter by job to page complete retained logs.'
  };
}

async function jobListReport(env, auth, config, params) {
  const prefix = params.get('prefix');
  assert(
    prefix === null || JOB_PREFIX.test(prefix),
    'invalid_prefix',
    'prefix must be 1–64 lowercase letters, numbers or hyphens'
  );
  const runtime = (await doRpc(env, 'ACCOUNTS', auth.account, 'account')).job_runtime || {};
  const names = visibleJobs(Object.keys(config.jobs).sort(), { prefix, patterns: auth.job_patterns });
  return { items: names.map(name => ({ name, value: config.jobs[name], runtime: runtime[name] || null })), prefix };
}

async function runDetailReport(env, auth, id) {
  const location = await doRpc(env, 'ACCOUNTS', auth.account, 'run-route', { id });
  const run = await doRpc(env, 'JOBS', `${auth.account}:${location.job}`, 'run', { id });
  assert(run.id, 'not_found', 'Run not found', 404);
  return { run, result: runResult(run) };
}

/** An ISO time parameter in milliseconds, or `fallback` when absent; upcoming() refuses an invalid one. */
function timeParam(params, name, fallback) {
  const value = params.get(name);
  return value ? Date.parse(value) : fallback;
}

/** Reporting endpoints share filters, integer units and bounded windows. */
export async function reports(route, request, env, auth) {
  const params = new URL(request.url).searchParams;
  const config = await doRpc(env, 'ACCOUNTS', auth.account, 'config');
  switch (route.handler) {
    case 'config-read':
      return { config };
    case 'upcoming': {
      const from = timeParam(params, 'from', Date.now());
      const to = timeParam(params, 'to', Date.now() + 86400000);
      const limit = Math.min(1000, Math.max(1, Number(params.get('limit')) || 100));
      return upcoming(config, from, to, limit);
    }
    case 'projection': {
      const account = await doRpc(env, 'ACCOUNTS', auth.account, 'account');
      const activity = await doRpc(env, 'ACCOUNTS', auth.account, 'activity');
      return projection(config, account, activity.counts);
    }
    case 'costs':
      return costsReport(env, auth, params);
    case 'runs':
      return runsReport(env, auth, config, params);
    case 'job-list':
      return jobListReport(env, auth, config, params);
    case 'run-detail':
      return runDetailReport(env, auth, route.params.id);
  }
}
