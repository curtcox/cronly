import { expect, it, vi } from 'vitest';
import { startJobEnrollment, pollJobEnrollment, verifyJobCredential } from './job-issuer.js';
import { fakeDbaIssuer } from '../../test-utils/dba-issuer.js';

const ORIGIN = 'https://devicebasedauth.org';
const enrollment = () => ({ enrollment_id: 'enr_12345678', approval_url: `${ORIGIN}/approve.html#enr_signed-ticket`, poll_url: `${ORIGIN}/api/v1/enrollments/enr_12345678?poll_token=private-poll-token`, expires_in: 900, interval: 5 });
const env = handler => ({ ENVIRONMENT: 'production', JOB_DBA_FETCH: vi.fn(handler) });

it('keeps enrollment and poll requests on the configured issuer, with manual redirects', async () => {
  const e = env(async () => Response.json(enrollment()));
  const started = await startJobEnrollment(e, 'signed-public-enrollment', 1000);
  expect(started.expires_at).toBe(901000);
  expect(e.JOB_DBA_FETCH).toHaveBeenCalledWith(`${ORIGIN}/api/v1/enrollments`, expect.objectContaining({ method: 'POST', redirect: 'manual' }));
  expect(e.JOB_DBA_FETCH.mock.calls[0][1].body).toBe('{"request":"signed-public-enrollment"}');
  e.JOB_DBA_FETCH.mockImplementation(async () => Response.json({ status: 'pending', interval: 5 }));
  expect((await pollJobEnrollment(e, started)).status).toBe('pending');
  await expect(pollJobEnrollment(e, { ...started, poll_url: 'https://other.example/api/v1/enrollments/enr_12345678?poll_token=private-poll-token' })).rejects.toMatchObject({ code: 'invalid_job_issuer_url' });
  expect(e.JOB_DBA_FETCH).toHaveBeenCalledTimes(2);
});
it('refuses redirected, oversized and foreign enrollment responses without following them', async () => {
  const e = env(async () => Response.redirect('https://other.example/enroll', 302));
  await expect(startJobEnrollment(e, 'signed')).rejects.toMatchObject({ code: 'job_issuer_redirect' });
  expect(e.JOB_DBA_FETCH).toHaveBeenCalledTimes(1);
  e.JOB_DBA_FETCH.mockImplementation(async () => new Response('x'.repeat(32769)));
  await expect(startJobEnrollment(e, 'signed')).rejects.toMatchObject({ code: 'job_issuer_response' });
  e.JOB_DBA_FETCH.mockImplementation(async () => Response.json(null));
  await expect(startJobEnrollment(e, 'signed')).rejects.toMatchObject({ code: 'job_issuer_response' });
  for (const changes of [{ poll_url: 'https://other.example/poll' }, { approval_url: 'https://other.example/approve' }, { expires_in: 86400 }, { interval: 0 }, { poll_url: `${ORIGIN}/api/v1/enrollments/enr_other123?poll_token=private-poll-token` }]) {
    e.JOB_DBA_FETCH.mockImplementation(async () => Response.json({ ...enrollment(), ...changes }));
    await expect(startJobEnrollment(e, 'signed')).rejects.toMatchObject({ code: 'job_issuer_response' });
  }
});
it('checks real signatures, status, audience, account, device key and granted budgets', async () => {
  const dba = await fakeDbaIssuer();
  const grants = [{ actions: ['hashbin:content:write'], limits: { spend_usd_per_month: 0.5 } }];
  const device = await dba.device({ acct: 'dba_alice', aud: ['hashbin.org'], grants });
  const e = { ENVIRONMENT: 'local', DBA_ISSUER: dba.issuer, JOB_DBA_FETCH: (...args) => dba.fetch(...args) };
  const expected = { requested_account: 'dba_alice', jkt: device.payload.cnf.jkt, access: { aud: ['hashbin.org'], grants: [{ ...grants[0], limits: { spend_usd_per_month: 1 } }], lifetime_seconds: 3600 } };
  expect((await verifyJobCredential(e, expected, device.credential)).cid).toBe(device.payload.cid);
  for (const changed of [{ ...expected, requested_account: 'dba_other' }, { ...expected, jkt: 'another-key' }, { ...expected, access: { ...expected.access, grants: [{ ...grants[0], limits: { spend_usd_per_month: 0.25 } }] } }]) {
    await expect(verifyJobCredential(e, changed, device.credential)).rejects.toMatchObject({ code: 'invalid_job_credential' });
  }
  await expect(verifyJobCredential(e, expected, device.credential.slice(0, -5) + 'aaaaa')).rejects.toMatchObject({ code: 'invalid_job_credential' });
  await expect(verifyJobCredential(e, expected, device.credential, { ...device.payload, cid: 'crd_abcdefgh' })).rejects.toMatchObject({ code: 'invalid_job_credential' });
});

it('accepts an owner-narrowed audience and rejects added audiences', async () => {
  const dba = await fakeDbaIssuer();
  const grant = { actions: ['subetha:publish'], limits: { spend_usd_per_month: 1 } };
  const device = await dba.device({ acct: 'dba_alice', aud: ['subetha.us'], grants: [grant] });
  const e = { ENVIRONMENT: 'local', DBA_ISSUER: dba.issuer, JOB_DBA_FETCH: (...args) => dba.fetch(...args) };
  const expected = { requested_account: 'dba_alice', jkt: device.payload.cnf.jkt, access: { aud: ['hashbin.org', 'subetha.us'], grants: [{ actions: ['hashbin:content:write'], limits: { spend_usd_per_month: 1 } }, grant], lifetime_seconds: 3600 } };
  expect((await verifyJobCredential(e, expected, device.credential)).aud).toEqual(['subetha.us']);
  const widened = await dba.device({ acct: 'dba_alice', aud: ['subetha.us', 'evil.example'], grants: [grant] });
  await expect(verifyJobCredential(e, { ...expected, jkt: widened.payload.cnf.jkt }, widened.credential)).rejects.toMatchObject({ code: 'invalid_job_credential' });
});
