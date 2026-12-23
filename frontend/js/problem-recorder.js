/**
 * What cronly may put in a problem report, for the workspace and the terminal script alike. SubEtha's
 * client removes secrets it can recognize; this keeps the rest of a customer's own content from
 * reaching it: names of jobs, actions, variables and secrets, inputs and outputs. It records in memory
 * only, and nothing is sent until the person has seen the report and agreed (docs/pages/problem-reports.md).
 */
import { Reporter } from '../vendor/subetha-reports.js';

/** cronly's own tokens, by their prefixes; SubEtha's client knows devicebasedauth.org's. */
const OWN_TOKENS = [/\b(?:crs|crk|crdt|tk|enr)_[\w.~-]+/g];
/** The parts of an API path that are the API's own words. */
const API_WORDS = new Set((
  'account access actions adopt api apply ask audit auth change changes config costs cron dba deposit dev explain ' +
  'export finish job-keys jobs keys link logout once pause projection prose public quote renew resume rotate run runs ' +
  'secrets start summary test to-cron triggers upcoming variables'
).split(' '));
/** What follows one of these is a customer's name or an id, even when it is spelled like a word above. */
const COLLECTIONS = new Set(['actions', 'changes', 'jobs', 'keys', 'once', 'runs', 'secrets', 'triggers', 'variables']);
/** Only these errors are the program's own faults, whose messages speak of code. Others may repeat what was typed. */
const FAULTS = new Set(['TypeError', 'ReferenceError', 'RangeError']);
const QUOTED = /(["'`“‘]).*?["'`”’]/gs;
const FRAME = /^\s*(?:at )?(?:async )?(?:([\w$.<> ]{1,80}?)(?: \(|@))?((?:(?:https?|file):\/)?\/[^\s()]+?):(\d+):(\d+)\)?$/;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;

// `/api/jobs/nightly/run` becomes `/api/jobs/*/run`: the route, without whose job it is.
export function routeOnly(address) {
  const parts = new URL(address, 'http://page.invalid').pathname.split('/');
  return parts.map((part, at) => (!part || (API_WORDS.has(part) && !COLLECTIONS.has(parts[at - 1])) ? part : '*')).join('/');
}

/** Function names and places in cronly's files; the message a stack repeats is not one of those. */
function framesOnly(stack, message) {
  if (typeof stack !== 'string') return '';
  const at = message ? stack.indexOf(message) : -1;
  const lines = (at < 0 ? stack : stack.slice(at + message.length)).split('\n');
  return lines.flatMap(line => {
    const [, name, file, row, column] = FRAME.exec(line) ?? [];
    return file ? [`at ${name || 'anonymous'} (${new URL(file, 'http://page.invalid').pathname.split('/').at(-1)}:${row}:${column})`] : [];
  }).join('\n');
}

/** An error as a report may hold it: its kind, its code and where it happened. */
export function errorOnly(error) {
  const { name, message, stack, code, status } = error !== null && typeof error === 'object' ? error : {};
  const kind = typeof name === 'string' && /^[A-Z][A-Za-z]{0,39}$/.test(name) ? name : 'Error';
  const text = typeof message === 'string' ? message : '';
  const known = [Number.isInteger(status) ? `HTTP ${status}` : '', CODE.test(code) ? code : ''].filter(Boolean).join(' ');
  return {
    name: kind,
    message: known || (FAULTS.has(kind) ? text.replace(QUOTED, '[left out]') : '') || '[message left out]',
    stack: framesOnly(stack, text)
  };
}

/**
 * One app's recorder. `secrets` gives values that are secret now, whatever their shape.
 * @param {{ app: string, version?: string, page?: () => string, secrets?: () => Iterable<string | null | undefined> }} options
 */
export function createRecorder({ app, version = 'unknown', page, secrets = () => [] }) {
  const reporter = new Reporter({ app, version, page, remove: [...OWN_TOKENS, secrets] });
  const noted = new WeakSet();
  return {
    reporter,
    /** Where reports go, from this deployment's own configuration; null leaves them off. */
    configure(settings, release) {
      reporter.configure({ topic: settings?.topic ?? null, key: settings?.key ?? null, ...(release ? { version: release } : {}) });
      return reporter.enabled;
    },
    /** What was done: a fixed name, and facts that are not the customer's words. */
    step: (what, detail) => reporter.step(what, detail),
    /** Keeps an error once, however many places see it. */
    error(error, requestId) {
      if (error !== null && typeof error === 'object') {
        if (noted.has(error)) return;
        noted.add(error);
      }
      reporter.error(errorOnly(error), { requestId });
    },
    request({ method, url, status, code, requestId }) {
      reporter.request({ method, url: routeOnly(url), status, code: CODE.test(code) ? code : null, requestId });
    }
  };
}
