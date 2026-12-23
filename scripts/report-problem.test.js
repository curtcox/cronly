import { expect, it } from 'vitest';
import { API_ROUTES } from '../src/api/routes.js';
import { errorOnly, routeOnly } from '../frontend/js/problem-recorder.js';
import { fakeReportsRelay } from '../test-utils/reports-relay.js';
import { reportProblem, scriptRecorder, terminal } from './report-problem.mjs';

const origin = new URL('https://cronly.example');

async function setup({ settings, answers = [] } = {}) {
  const relay = await fakeReportsRelay();
  const requests = [];
  const said = [];
  return {
    relay, requests, said,
    io: { say: text => said.push(text), ask: async question => { said.push(question); return answers.shift() ?? ''; } },
    async fetchImpl(url, init) {
      requests.push(new URL(url).href);
      if (new URL(url).origin === origin.origin) {
        return Response.json({ git_sha: 'a'.repeat(40), problem_reports: settings === undefined ? relay.settings : settings });
      }
      return Response.json(await relay.accept(init.body), { status: 201 });
    }
  };
}

it('keeps a route and drops whose it is, even when a name is spelled like a route', () => {
  expect(routeOnly('/api/jobs/payroll-acme/run?dry_run=1')).toBe('/api/jobs/*/run');
  expect(routeOnly('/api/jobs/run/run')).toBe('/api/jobs/*/run');
  expect(routeOnly('/api/secrets/stripe-live/rotate')).toBe('/api/secrets/*/rotate');
  expect(routeOnly('/api/runs/user_1:payroll:1766448000000')).toBe('/api/runs/*');
  for (const { path } of API_ROUTES.filter(route => route.path.startsWith('/api/') && !/webhook|leaked|domain|summary|events|quote|books|prices/.test(route.path))) {
    expect(routeOnly(path.replaceAll(/:(\w+)/g, 'x-$1')), path).toBe(path.replace(':mode', '*').replaceAll(/:\w+/g, '*'));
  }
});

it('keeps an error’s kind, code and place, and not what it repeats', () => {
  const typed = 'hunter2-typed-by-a-person';
  let parse;
  try { JSON.parse(typed); } catch (error) { parse = error; }
  let fault;
  try { ({ [typed]: undefined })[typed].x; } catch (error) { fault = error; }
  for (const error of [parse, fault, new Error(typed), typed, { name: typed, message: typed, stack: typed, code: `${typed}!` }, null, undefined]) {
    expect(JSON.stringify(errorOnly(error))).not.toContain('hunter2');
  }
  expect(errorOnly(fault)).toMatchObject({ name: 'TypeError', message: expect.stringContaining('undefined') });
  expect(errorOnly(fault).stack).toMatch(/report-problem\.test\.js:\d+:\d+/);
  expect(errorOnly(Object.assign(new Error(typed), { status: 503, code: 'ledger_unavailable' })).message).toBe('HTTP 503 ledger_unavailable');
  // A message can be laid out like a stack.
  const forged = new Error(`x\n    at ${typed} (https://a.example/f.js:1:1)`);
  expect(JSON.stringify(errorOnly(forged))).not.toContain('hunter2');
});

it('sends a terminal report only after showing it and hearing yes, without any planted secret', async () => {
  const planted = {
    session: 'crs_eyJhY2NvdW50IjoidXNlcl8xIn0.c2lnbmF0dXJl', ticket: 'plainticket', code: 'one time words', key: 'crk_abc123def456', trigger: 'tk_zyx987wvu654'
  };
  const t = await setup({ answers: ['y', `It broke after I pasted ${planted.key} and ${planted.ticket}`, 'yes'] });
  const recorder = scriptRecorder('cronly terminal', () => [planted.session, planted.ticket, planted.code]);
  recorder.step('waiting for approval', { note: planted.trigger, more: planted.code });
  recorder.request({ method: 'POST', url: `/api/auth/dba/finish?code=${planted.code}`, status: 503, code: 'sign_in_unavailable', requestId: '9a1b2c3d4e5f6789-ORD' });
  recorder.error(new Error(`token ${planted.session} ${planted.ticket}`));
  const id = await reportProblem({ recorder, origin, io: t.io, offer: true, fetchImpl: t.fetchImpl });
  expect(t.requests).toEqual(['https://cronly.example/api/public/config', 'https://subetha.us/v1/reports']);
  const [{ text, topic, body }] = t.relay.reports;
  expect(topic).toBe('@example/app-reports');
  expect(t.said).toContain(text);
  expect(JSON.parse(text)).toMatchObject({ id, app: 'cronly terminal', requests: [{ path: '/api/auth/dba/finish', status: 503, request_id: '9a1b2c3d4e5f6789-ORD' }] });
  expect(text).toContain('It broke after I pasted');
  for (const [name, value] of Object.entries(planted)) for (const sent of [text, body, t.said.join('\n')]) expect(sent, name).not.toContain(value);
});

it('sends nothing without a yes, a topic or a person', async () => {
  for (const [answers, settings, last] of [
    [['n'], undefined, 'Report this problem?'], [['y', '', 'n'], undefined, 'Not sent.'], [['y', '', ''], undefined, 'Not sent.'], [['y', '', 'y'], null, undefined]
  ]) {
    const t = await setup({ answers, settings });
    expect(await reportProblem({ recorder: scriptRecorder('t', () => []), origin, io: t.io, offer: true, fetchImpl: t.fetchImpl })).toBeNull();
    expect(t.requests).toEqual(['https://cronly.example/api/public/config']);
    expect(t.said.at(-1) ?? '').toContain(last ?? '');
    if (settings === null) expect(t.said).toEqual([]);
  }
  const t = await setup();
  expect(await reportProblem({ recorder: scriptRecorder('t', () => []), origin, io: null, fetchImpl: t.fetchImpl })).toBeNull();
  expect(t.requests).toEqual([]);
  expect(terminal({ input: { isTTY: false }, output: { isTTY: true } })).toBeNull();
});
