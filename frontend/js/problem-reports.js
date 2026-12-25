/** "Report a problem" in the workspace: what it records, when it offers a report, and its button. */
import { offerReport, openReportDialog, watchErrors } from '../vendor/subetha-reports.js';
import { getDbaSession, getLocalUser, onRequestEnd } from './api.js';
import { createRecorder } from './problem-recorder.js';

const PAGES = ['dashboard', 'jobs', 'actions', 'variables', 'secrets', 'upcoming', 'runs', 'costs', 'ask', 'account'];
/** The person's own answers at sign-in, not faults. */
const REFUSALS = ['access_denied', 'denied', 'expired', 'popup_blocked'];
const FAULTS = ['TypeError', 'ReferenceError', 'RangeError'];

const recorder = createRecorder({
  app: 'cronly',
  page: () => location.pathname,
  secrets: () => [getDbaSession(), getLocalUser()]
});
const button = /** @type {HTMLButtonElement} */ (document.querySelector('#report-problem'));
const dialog = { readers: `the people who run ${location.host}`, days: 30 };
// What fails before the page knows where reports go is offered once it does.
let waiting = false;
let ready = false;

export const step = recorder.step;

function offer() {
  if (ready) offerReport(recorder.reporter, dialog);
  else waiting = true;
}

/** Turns the button on when this deployment has somewhere to send reports. */
export function useSettings({ problem_reports: settings, git_sha: release }) {
  ready = recorder.configure(settings, release);
  button.hidden = !ready;
  if (!ready) return;
  dialog.days = settings.days;
  if (waiting) offer();
}

/** An action failed and the page said so. Refusals and mistyped input are answers; only a fault is offered. */
export function actionFailed(error) {
  // How an API request ended is recorded with the request.
  if (Number.isInteger(error?.status) && error.status < 500) return;
  recorder.error(error);
  if (FAULTS.includes(error?.name)) offer();
}

/** Signing in failed, which nobody signed out could otherwise report. */
export function signInFailed(error) {
  recorder.step('sign-in failed', { code: error?.code, status: error?.status });
  recorder.error(error);
  if (!REFUSALS.includes(error?.code)) offer();
}

/** Which page was opened. */
export const pageShown = page => recorder.step('page shown', { page: PAGES.includes(page) ? page : 'unknown' });

/**
 * A run the person looked at. A failed one is kept with its id. A scheduled run's id also names the
 * account and the job, so only its time is kept; an id its caller chose is left out.
 */
export function runShown(run) {
  const facts = { status: run.status, http_status: run.http_status, trigger: run.trigger };
  recorder.step('run shown', facts);
  if (!['failure', 'paused', 'expired'].includes(run.status)) return;
  const [, id, due] = /(?:^|:)(?:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?::retry)*)|(\d{12,14})(?::retry)*)$/.exec(run.id) ?? [];
  recorder.error(
    { name: 'FailedRun', status: Number.isInteger(run.http_status) ? run.http_status : undefined, code: run.reason },
    id ?? (due && new Date(Number(due)).toISOString())
  );
}

onRequestEnd(request => {
  recorder.request(request);
  if (navigator.onLine !== false && (request.status === undefined || request.status >= 500)) offer();
});
watchErrors({ error: error => recorder.error(error) }, { offer });
button.addEventListener('click', () => openReportDialog(recorder.reporter, dialog));
