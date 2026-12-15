// why: A job pairs a schedule with an action; this lists each one's name and schedule.
export async function run(ctx) {
  const jobs = ctx.state.jobs.jobs || ctx.state.jobs.items || [];
  ctx.show('table', jobs.map(job => ({ job: job.name || job.id, schedule: job.cron || job.schedule || '', paused: Boolean(job.paused) })));
  ctx.log(`${jobs.length} job(s).`);
}
