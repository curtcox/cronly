import { describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { AccountDO } from '../src/durable-objects/account-do.js';
import { JobDO } from '../src/durable-objects/job-do.js';
import { SafetyDO } from '../src/durable-objects/safety-do.js';
import { namespace } from '../test-utils/storage.js';
import { rpc } from '../src/rpc/rpc.js';
import { readVectors, runVector, substitute } from './run-vectors.mjs';

const STEP_FIELDS = new Set(['as', 'method', 'path', 'json', 'headers', 'expect', 'capture']);

describe('conformance vectors schema', () => {
  const vectors = readVectors();

  it('cover actions, triggers, quotes, and holds', () => {
    expect(new Set(vectors.map(v => v.suite))).toEqual(
      new Set(['actions.json', 'triggers.json', 'quotes.json', 'holds.json'])
    );
  });

  it('use only known step fields and well-formed expectations', () => {
    for (const vector of vectors) {
      expect(vector.id).toMatch(/^[a-z0-9-]+$/);
      expect(vector.says, vector.id).toMatch(/\.$/);
      expect(vector.steps.length, vector.id).toBeGreaterThan(0);
      for (const step of vector.steps) {
        for (const key of Object.keys(step)) {
          expect(STEP_FIELDS.has(key), `${vector.id}: ${key}`).toBe(true);
        }
        expect(step.path, vector.id).toMatch(/^\//);
        expect(Number.isInteger(step.expect?.status), vector.id).toBe(true);
      }
    }
  });

  it('reference only variables defined by the run or captured earlier', () => {
    for (const vector of vectors) {
      const known = new Set(['run']);
      for (const step of vector.steps) {
        for (const [, name] of JSON.stringify(step).matchAll(/\{\{([\w-]+)\}\}/g)) {
          // Allow cronly action templates like {{var.base}}, {{secret.token}}, {{input.message}}.
          if (name.includes('.')) continue;
          expect(known.has(name), `${vector.id}: ${name}`).toBe(true);
        }
        for (const name of Object.keys(step.capture ?? {})) known.add(name);
      }
    }
  });
});

describe('conformance runner', () => {
  const answer = (status, body) => async () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const adapter = mockFetch => ({
    origin: 'http://server.test',
    headers: id => ({ Authorization: `Test ${id}` }),
    fetch: mockFetch
  });

  it('preserves JSON types on whole-variable substitution', () => {
    const vars = new Map([
      ['n', 71],
      ['s', 'x']
    ]);
    expect(substitute({ a: '{{n}}', b: 'v{{n}}{{s}}' }, vars)).toEqual({ a: 71, b: 'v71x' });
  });

  it('fails on wrong status, wrong body value, or bare error without error+code', async () => {
    const step = { path: '/x', expect: { status: 200, body: { token: { $prefix: 'tk_' } } } };
    expect(await runVector({ id: 'v', steps: [step] }, adapter(answer(201, { token: 'tk_1' })))).toEqual([
      'v step 1.status: expected 200, got 201'
    ]);
    expect((await runVector({ id: 'v', steps: [step] }, adapter(answer(200, { token: 'bad' }))))[0]).toMatch(
      /starting with "tk_"/
    );
    const errStep = { path: '/x', expect: { status: 400 } };
    expect(await runVector({ id: 'v', steps: [errStep] }, adapter(answer(400, { error: 'no code' })))).toEqual([
      'v step 1: errors must be JSON with error and code strings'
    ]);
  });
});

describe('cronly Worker conformance', () => {
  const vectors = readVectors();

  for (const vector of vectors) {
    it(`${vector.suite}: ${vector.id}`, async () => {
      const env = {
        ENVIRONMENT: 'local',
        APP_ORIGIN: 'https://cronly.org',
        TOKEN_SIGNING_KEY: 'conformance-signing-key',
        SECRETS_MASTER_KEY: 'conformance-master-key',
        RUN_QUEUE: { send: vi.fn(async () => {}) }
      };
      env.ACCOUNTS = namespace(AccountDO, env);
      env.JOBS = namespace(JobDO, env);
      env.SAFETY = namespace(SafetyDO, env);
      const seen = new Set();
      const adapter = {
        origin: 'https://cronly.org',
        async headers(identity, { funded }) {
          if (!seen.has(identity)) {
            seen.add(identity);
            await rpc(env.ACCOUNTS, identity, 'init', { account: identity });
            if (funded) await rpc(env.ACCOUNTS, identity, 'deposit', { id: `fund-${identity}`, amount: 1000000 });
          }
          return { Authorization: `LocalDev ${identity}` };
        },
        fetch: (url, init) => worker.fetch(new Request(url, init), env)
      };
      expect(await runVector(vector, adapter)).toEqual([]);
    });
  }
});
