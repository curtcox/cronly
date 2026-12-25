const DAY = 86400000;

/** Compact history is cached for a single JobDO isolate until its next write. */
export async function runSummaries(job) {
  if (!job.historyCache) job.historyCache = [...(await job.storage.list({ prefix: 'history:' })).values()];
  return job.historyCache;
}
export async function readRun(job, id) {
  const summary = await job.storage.get(`history:${id}`);
  return summary ? readRunRecord(job, summary) : job.storage.get(`run:${id}`);
}
export async function readRunRecord(job, summary) {
  const { pending, retry: _retry, settlement, ...publicSummary } = summary;
  // Older pending records kept their full metadata in a separate run row.
  if (pending) return { ...publicSummary, ...pending };
  const { completion, ...body } = (await job.storage.get(`run:${summary.id}`)) || publicSummary;
  // Finalization commits only the compact index. The immutable staged body is
  // already durable before billing; overlay the committed settlement metadata.
  if (settlement && completion) {
    const { input: _input, key_id: _key, ...result } = { ...body, ...completion, ...publicSummary, ...settlement };
    delete result.runtime_published;
    return result;
  }
  return body;
}
/**
 * Index a run; `parent` is a completed run finalized in the same transaction (a refused retry's).
 * @param {any} job
 * @param {any} run
 * @param {boolean} [finalized]
 * @param {any} [settings]
 * @param {any} [retry]
 * @param {any} [parent]
 */
export async function indexRun(job, run, finalized = false, settings = null, retry, parent) {
  const summary = summarize(run, finalized, retry);
  const wake = summary.pending && !summary.pending.enqueued;
  const final = parent ? summarize(parent, true) : null;
  if (finalized || wake || settings || final)
    await job.storage.transaction(async tx => {
      await tx.put(`history:${summary.id}`, summary);
      if (final) await tx.put(`history:${final.id}`, final);
      if (settings) await tx.put('settings', settings);
      // Pending outboxes and budget pauses commit with their wakeups, so a failed
      // enqueue or restart cannot strand dispatch or the next budget window.
      const next = wake ? Date.now() + 1000 : settings?.resume_at;
      if (next) {
        const alarm = await tx.getAlarm();
        if (alarm === null || alarm > next) await tx.setAlarm(next);
      }
    });
  else await job.storage.put(`history:${summary.id}`, summary);
  if (job.historyCache)
    job.historyCache = [
      summary,
      ...(final ? [final] : []),
      ...job.historyCache.filter(r => r.id !== summary.id && r.id !== final?.id)
    ];
}
function summarize(run, finalized = false, retry) {
  const {
    id,
    job,
    status,
    created_at,
    trigger,
    scheduled_at,
    finished_at,
    cost_microdollars,
    http_status,
    reason
  } = run;
  const summary = {
    id,
    job,
    status,
    created_at,
    trigger,
    scheduled_at,
    finished_at,
    cost_microdollars,
    http_status,
    reason
  };
  if (retry) summary.retry = retry;
  if (finalized) summary.settlement = { subrequests: run.subrequests, runtime_published: true };
  // Pending metadata fits in the compact index; only completed logs need a body row.
  if (status === 'queued' || status === 'running') {
    const { expires_at, reserved_microdollars, attempt, key_id, enqueued } = run;
    summary.pending = { expires_at, reserved_microdollars, attempt, key_id, enqueued };
  }
  return summary;
}
export async function pruneRunHistory(job) {
  const records = (await runSummaries(job))
    .map(r => [`history:${r.id}`, r])
    .sort(([, a], [, b]) => b.created_at - a.created_at);
  for (const [index, [key, run]] of records.entries()) {
    // These rows are also recovery outboxes. Retention must not discard paid
    // work or a retry that has not yet been reserved, even after a long outage.
    if (['queued', 'running'].includes(run.status) || run.retry?.dispatch) continue;
    if (index < 1000 && run.created_at >= Date.now() - 30 * DAY) continue;
    await job.storage.transaction(async tx => {
      await tx.delete(`run:${run.id}`);
      await tx.delete(key);
    });
    job.historyCache = job.historyCache.filter(r => r.id !== run.id);
  }
}

/** Clear a dispatched retry from the compact summary and its cached copy. */
export async function replaceRunSummary(job, id, summary) {
  await job.storage.put(`history:${id}`, summary);
  if (job.historyCache) job.historyCache = job.historyCache.map(run => (run.id === id ? summary : run));
}
