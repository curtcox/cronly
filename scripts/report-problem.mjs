/**
 * "Report a problem" for cronly's terminal scripts. It prints exactly what would be sent and asks;
 * without a person at the terminal it does nothing. Everything goes to stderr, because stdout may
 * be going into a secret store.
 */
import { createInterface } from 'node:readline/promises';
import { createRecorder } from '../frontend/js/problem-recorder.js';
import { problemReportSettings } from '../src/services/problem-reports.js';

const yes = answer => /^y(es)?$/i.test(answer.trim());

/** A terminal with a person at it, or null. */
export function terminal({ input = process.stdin, output = process.stderr } = {}) {
  if (!input.isTTY || !output.isTTY) return null;
  return {
    say: text => output.write(`${text}\n`),
    async ask(question) {
      const lines = createInterface({ input, output });
      try {
        return await lines.question(question);
      } finally {
        lines.close();
      }
    }
  };
}

/** The recorder a script starts with; `secrets` gives what it holds that must never be sent. */
export const scriptRecorder = (app, secrets) => createRecorder({ app, secrets });

/** Asks this cronly deployment, not SubEtha, where its problem reports go. */
async function reportSettings(origin, fetchImpl) {
  const response = await fetchImpl(new URL('/api/public/config', origin), { redirect: 'error', signal: AbortSignal.timeout(10000) });
  const config = response.ok ? await response.json() : {};
  return { settings: problemReportSettings(JSON.stringify(config.problem_reports ?? null)), release: config.git_sha };
}

/**
 * Shows the report and sends it only after a yes. `offer` asks first, after a failure.
 * Resolves with the report's number, or null; a failure here never hides the original one.
 */
export async function reportProblem({ recorder, origin, io, offer = false, fetchImpl = fetch }) {
  if (!io) return null;
  const host = new URL(origin).host;
  try {
    const { settings, release } = await reportSettings(origin, fetchImpl);
    if (!recorder.configure(settings, /^[\w.-]{1,64}$/.test(release) ? release : undefined) || !settings) {
      if (!offer) io.say(`${host} takes no problem reports.`);
      return null;
    }
    // Nothing is kept on this computer, so each run counts as a new device.
    recorder.reporter.configure({ fetch: fetchImpl, storage: { getItem: () => null, setItem() {} } });
    if (offer && !yes(await io.ask("Report this problem? You'll see what is sent first. [y/N] "))) return null;
    const built = recorder.reporter.build(await io.ask('What went wrong? (optional) '));
    io.say(built.text);
    io.say(
      `\nNothing has been sent yet. This is exactly what would be sent. Only the people who run ${host} can read it, ` +
      `and it is deleted after ${settings.days} days.`
    );
    if (!yes(await io.ask('Send it? [y/N] '))) {
      io.say('Not sent.');
      return null;
    }
    const { id } = await recorder.reporter.send(built);
    io.say(`Sent. The report number is ${id}. Quote it if you ask about this, or to have it deleted.`);
    return id;
  } catch (error) {
    io.say(`The report wasn't sent: ${error.message}`);
    return null;
  }
}
