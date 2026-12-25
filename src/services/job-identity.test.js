import { expect, it } from 'vitest';
import { newJobIdentity, openJobIdentity, jobEnrollmentRequest, rotateJobIdentity, jobIdentityMetadata, normalizeJobAccess, unlistedAudiences } from './job-identity.js';
import { decodeJws, importJwk, verifyJws } from '../vendor/devicebasedauth/jose.js';
import { decryptSecret } from './secrets.js';

const env = { ENVIRONMENT: 'local', SECRETS_MASTER_KEY: 'job-test-master' };
const access = () => ({ aud: ['hashbin.org', 'subetha.us'], grants: [
  { actions: ['hashbin:content:write'], limits: { spend_usd_per_month: 1 } },
  { actions: ['subetha:publish'], resources: ['@me/nightly_*'], limits: { spend_usd_per_month: 0.25 } }
] });

it('stores only encrypted job key material, with distinct identities per job', async () => {
  const one = await newJobIdentity(env, 'alice', 'nightly', 'acct_alice', access());
  const two = await newJobIdentity(env, 'alice', 'other', 'acct_alice', access());
  expect(one.jkt).not.toBe(two.jkt);
  expect(JSON.stringify(one)).not.toMatch(/private_jwk|"d":|hashbin:content:write/);
  const opened = await openJobIdentity(env, 'alice', 'nightly', one);
  expect(opened.privateKey.extractable).toBe(false);
  await expect(crypto.subtle.exportKey('jwk', opened.privateKey)).rejects.toThrow();
  expect(opened.access.grants).toEqual(access().grants);
  expect(Object.keys(jobIdentityMetadata(one)).sort()).toEqual(['created_at', 'jkt', 'key_version']);
});
it('binds ciphertext to both job and account, separate from ordinary customer secrets', async () => {
  const record = await newJobIdentity(env, 'alice', 'nightly', 'acct_alice', access());
  await expect(openJobIdentity(env, 'bob', 'nightly', record)).rejects.toThrow();
  await expect(openJobIdentity(env, 'alice', 'other', record)).rejects.toThrow();
  await expect(decryptSecret(env, 'alice', 'nightly', record.sealed)).rejects.toThrow();
  await expect(openJobIdentity(env, 'alice', 'nightly', { ...record, jkt: 'forged' })).rejects.toThrow();
});
it('signs an exact public enrollment with a pinned owner and revocation observer, without return_origin', async () => {
  const record = await newJobIdentity(env, 'alice', 'nightly', 'acct_alice', access());
  const request = await jobEnrollmentRequest(env, 'alice', 'nightly', record, 1800000000);
  const { header } = decodeJws(request);
  const signed = await verifyJws(request, await importJwk(header.jwk));
  expect(header).toMatchObject({ typ: 'dba-enroll+jwt', alg: 'ES256' }); expect(header.jwk).not.toHaveProperty('d');
  expect(signed.payload).toMatchObject({ iat: 1800000000, aud: access().aud, grants: access().grants, requested_account: 'acct_alice', requested_by: 'https://cronly.org', revocation_observers: ['cronly.org'], device: { kind: 'server', name: 'cronly.org job nightly', key_protection: 'software' } });
  expect(signed.payload).not.toHaveProperty('return_origin');
});
it('rotates the master while keeping the same job key and approval request', async () => {
  const old = { SECRETS_KEYRING: JSON.stringify({ active: 'old', keys: { old: 'old-master' } }) };
  const next = { SECRETS_KEYRING: JSON.stringify({ active: 'new', keys: { old: 'old-master', new: 'new-master' } }) };
  const retired = { SECRETS_KEYRING: JSON.stringify({ active: 'new', keys: { new: 'new-master' } }) };
  const record = await newJobIdentity(old, 'alice', 'nightly', 'acct_alice', access());
  const rotated = await rotateJobIdentity(next, 'alice', 'nightly', record);
  expect(rotated.jkt).toBe(record.jkt); expect(rotated.created_at).toBe(record.created_at);
  expect(rotated.sealed.key_version).toBe('new'); expect(rotated.sealed.iv).not.toBe(record.sealed.iv);
  expect((await openJobIdentity(retired, 'alice', 'nightly', rotated)).access).toEqual(normalizeJobAccess(access()));
  await expect(openJobIdentity(retired, 'alice', 'nightly', record)).rejects.toMatchObject({ code: 'secret_key_unavailable' });
});
it('refuses broad, unbounded, mismatched or oversized grants before key generation', () => {
  const cases = [
    { aud: ['evil.example'], grants: access().grants },
    { aud: ['hashbin.org'], grants: [{ actions: ['hashbin:*'], limits: { spend_usd_per_month: 1 } }] },
    { aud: ['hashbin.org'], grants: [{ actions: ['hashbin:session'], limits: { spend_usd_per_month: 1 } }] },
    { aud: ['hashbin.org'], grants: [{ actions: ['hashbin:content:write'] }] },
    { aud: ['hashbin.org'], grants: [{ actions: ['subetha:publish'], limits: { spend_usd_per_month: 1 } }] },
    { ...access(), requested_account: 'acct_other' },
    { ...access(), lifetime_seconds: 3600000 },
    { aud: ['hashbin.org'], grants: [{ actions: ['hashbin:content:write'], limits: { spend_usd_per_month: 0.0000001 } }] },
    { aud: ['hashbin.org'], grants: [{ actions: ['hashbin:content:write'], resources: Array.from({ length: 64 }, (_, i) => `item-${i}-${'x'.repeat(100)}`), limits: { spend_usd_per_month: 1 } }] }
  ];
  for (const value of cases) expect(() => normalizeJobAccess(value)).toThrow();
});

const task = (aud = ['tasks.example.com'], namespace = 'todospace') => ({
  aud, grants: [{ actions: [`${namespace}:system:run`], resources: ['org:org_1'], limits: { spend_usd_per_month: 1 } }]
});
it('takes any other audience with the namespace DBA registered for it, and seals that with the identity', async () => {
  expect(unlistedAudiences({ aud: ['hashbin.org', 'tasks.example.com', 'localhost', 'Bad.example', '10.0.0.1', 7] })).toEqual(['tasks.example.com']);
  expect(unlistedAudiences(null)).toEqual([]);
  const namespaces = { 'tasks.example.com': 'todospace' };
  expect(normalizeJobAccess(task(), namespaces).aud).toEqual(['tasks.example.com']);
  expect(() => normalizeJobAccess(task())).toThrow('registered at devicebasedauth.org');
  expect(() => normalizeJobAccess(task(['tasks.example.com'], 'other'), namespaces)).toThrow('explicit actions');
  const record = await newJobIdentity(env, 'alice', 'digest', 'acct_alice', task(), namespaces);
  const rotated = await rotateJobIdentity(env, 'alice', 'digest', record);
  expect((await openJobIdentity(env, 'alice', 'digest', rotated)).access.aud).toEqual(['tasks.example.com']);
  const { payload } = decodeJws(await jobEnrollmentRequest(env, 'alice', 'digest', record));
  expect(payload.aud).toEqual(['tasks.example.com']); expect(payload).not.toHaveProperty('namespaces');
});
it('never lets another site stand in for a known one, move money in tally, or share a namespace within a job', () => {
  for (const namespace of ['hashbin', 'dba', 'cronly', 'github', 'tally', 'Bad', '', undefined])
    expect(() => normalizeJobAccess(task(['evil.example'], namespace), { 'evil.example': namespace })).toThrow();
  const two = { aud: ['a.example', 'b.example'], grants: [...task().grants, ...task().grants] };
  expect(() => normalizeJobAccess(two, { 'a.example': 'todospace', 'b.example': 'todospace' })).toThrow('separate jobs');
});
