import { it, expect } from 'vitest';
import { price, passesFloor, passesCeiling, margin, MARGIN_CEILING, PRICES } from './pricing.js';
import { COST_POLICY, worstCaseCost, DBA_MAX_VERIFICATIONS, dbaVerifications, ledgerTerm } from './cost-policy.js';
import { OPERATIONS } from './operation-registry.js';
it('keeps every price above the cost floor, including JS extremes', () => {
  for (const [op, rule] of Object.entries(OPERATIONS)) {
    for (const action of [{ type: 'http' }, { type: 'ai', provider: 'anthropic' }, { type: 'javascript', cpu_ms: 10, subrequests: 0 }, { type: 'javascript', cpu_ms: 30000, subrequests: 50 }]) {
      expect(Number.isSafeInteger(price(op, action))).toBe(true);
      expect(passesFloor(op, action), `${op}: ${JSON.stringify(action)}`).toBe(true);
      if (rule.unattendedCheck) {
        expect(passesFloor(op, action, { dba: true, unattended: true }), `${op} unattended: ${JSON.stringify(action)}`).toBe(true);
      }
    }
  }
  for (let job_count = 0; job_count <= COST_POLICY.maxJobs; job_count++) {
    expect(passesFloor('read', { job_count }), `read: ${job_count} jobs`).toBe(true);
    expect(price('read', { job_count }) * COST_POLICY.revenueKept).toBeGreaterThanOrEqual(COST_POLICY.minimumMargin * Math.ceil(worstCaseCost('read', { job_count })));
  }
  // Prose is a flat fee (DBA B13): tokens and DBA's broker fee are paid outside cronly.
  expect(price('prose')).toBe(PRICES.proseBase);
  for (let dba = 0; dba <= DBA_MAX_VERIFICATIONS; dba++) expect(passesFloor('prose', {}, { dba }), `prose with ${dba} verifications`).toBe(true);
});
it('keeps every charge for measured CPU time above the floor, with and without the daily activation', () => {
  const below = [];
  for (const op of /** @type {const} */ (['run', 'hook'])) for (const options of [{}, { dba: true }, { dba: DBA_MAX_VERIFICATIONS }, { dba: true, unattended: true }]) {
    for (const subrequests of [0, 1, 50]) for (const cpu_ms of [10, 100, 1000, 30000]) {
      const limit = { type: 'javascript', cpu_ms, subrequests };
      // Every millisecond up to 2.2 seconds, then every 97th up to the latest stop.
      const times = Array.from({ length: Math.min(cpu_ms, 100) + COST_POLICY.jsCpuOverrunMs + 1 }, (_, ms) => ms);
      for (let ms = times.length; ms <= cpu_ms + COST_POLICY.jsCpuOverrunMs; ms += 97) times.push(ms);
      for (const measured_cpu_ms of [undefined, ...times]) for (const [paid, spent] of [[0, 0], [PRICES.jsActivation, COST_POLICY.dynamicWorkerDay]]) {
        const action = { ...limit, measured_cpu_ms };
        const charge = price(op, action, options) - paid;
        const cost = COST_POLICY.minimumMargin * (Math.ceil(worstCaseCost(op, action, options) - spent) + ledgerTerm(charge));
        if (charge * COST_POLICY.revenueKept < cost || charge > price(op, limit, options) - paid) below.push({ op, options, action, charge });
      }
    }
  }
  expect(below).toEqual([]);
});
it('keeps prices above the floor for work started by a devicebasedauth.org credential (S5)', () => {
  // Hooks are public (trigger tokens), so no DBA credential is verified for them.
  for (const op of ['run', 'change', 'read']) {
    for (const action of [{ type: 'http' }, { type: 'ai', provider: 'anthropic' }, { type: 'javascript', cpu_ms: 10, subrequests: 0 }, { type: 'javascript', cpu_ms: 30000, subrequests: 50 }]) {
      expect(passesFloor(op, action, { dba: true }), `${op} via DBA: ${JSON.stringify(action)}`).toBe(true);
    }
  }
  for (let job_count = 0; job_count <= COST_POLICY.maxJobs; job_count++) expect(passesFloor('read', { job_count }, { dba: true }), `read via DBA: ${job_count} jobs`).toBe(true);
  // Prose's fixed base dwarfs one verification.
  expect(PRICES.proseBase * COST_POLICY.revenueKept).toBeGreaterThanOrEqual(COST_POLICY.minimumMargin * Math.ceil(COST_POLICY.dbaVerification));
  expect(price('read', {}, { dba: true })).toBe(PRICES.read + PRICES.dbaRequest);
  expect(price('run', { type: 'http' }, { dba: true })).toBe(PRICES.run + PRICES.dbaRequest);
  expect(price('change', {}, { dba: true })).toBe(PRICES.change);
  // Linking pays DBA's sign-in; online decisions pay DBA's decision. Both are priced on their own worst case.
  expect(price('dba_link')).toBe(PRICES.dbaLink);
  expect(passesFloor('dba_link')).toBe(true);
  expect(passesCeiling('dba_link')).toBe(true);
  expect(price('one_shot')).toBe(PRICES.oneShot);
  expect(passesFloor('one_shot')).toBe(true);
  expect(passesCeiling('one_shot')).toBe(true);
  // The decision's request is verified once, and its route's own charge pays for that.
  expect(passesFloor('dba_decision')).toBe(true);
});
it('keeps every SKU under the 50% §4.2.2 margin ceiling except the owner-approved prose flat fee', () => {
  for (const [op, rule] of Object.entries(OPERATIONS)) {
    if (op === 'prose') {
      expect(margin('prose')).toBeGreaterThan(MARGIN_CEILING);
      continue;
    }
    for (const action of [
      { type: 'http' },
      { type: 'ai', provider: 'anthropic' },
      { type: 'javascript', cpu_ms: 10, subrequests: 0 },
      { type: 'javascript', cpu_ms: 30000, subrequests: 50 }
    ]) {
      expect(passesCeiling(op, action), `${op}: ${JSON.stringify(action)}`).toBe(true);
      if (rule.dbaSurcharge) {
        for (let dba = 1; dba <= DBA_MAX_VERIFICATIONS; dba++) {
          expect(passesFloor(op, action, { dba }), `${op} dba=${dba}`).toBe(true);
          expect(passesCeiling(op, action, { dba }), `${op} dba=${dba}`).toBe(true);
        }
      }
    }
  }
  for (let job_count = 0; job_count <= COST_POLICY.maxJobs; job_count++) {
    expect(passesCeiling('read', { job_count }), `read: ${job_count} jobs`).toBe(true);
  }
});
it('charges one dbaRequest per verification after timed challenges, within the floor (S5)', () => {
  expect([true, 1, 2, DBA_MAX_VERIFICATIONS, DBA_MAX_VERIFICATIONS + 3, false, 0, -1, 1.5, '2', undefined].map(dbaVerifications)).toEqual([1, 1, 2, 6, 6, 0, 0, 0, 0, 0, 0]);
  for (let dba = 1; dba <= DBA_MAX_VERIFICATIONS; dba++) {
    for (const op of ['run', 'change', 'read']) {
      for (const action of [{ type: 'http' }, { type: 'javascript', cpu_ms: 30000, subrequests: 50 }]) expect(passesFloor(op, action, { dba }), `${op} with ${dba} verifications`).toBe(true);
    }
    for (let job_count = 0; job_count <= COST_POLICY.maxJobs; job_count++) expect(passesFloor('read', { job_count }, { dba }), `read: ${job_count} jobs, ${dba} verifications`).toBe(true);
    expect(price('read', {}, { dba })).toBe(PRICES.read + dba * PRICES.dbaRequest);
    expect(price('change', {}, { dba })).toBe(PRICES.change);
  }
  // Prose's fixed base covers the most verifications a request can carry.
  expect(PRICES.proseBase * COST_POLICY.revenueKept).toBeGreaterThanOrEqual(COST_POLICY.minimumMargin * Math.ceil(DBA_MAX_VERIFICATIONS * COST_POLICY.dbaVerification));
});
