import { issuerSigner, jwksFor, signCredential, signAccessToken, signConnectorToken, signStatusList } from '../src/vendor/devicebasedauth/issuer.js';
import { createProof } from '../src/vendor/devicebasedauth/credential.js';
import { generateKeyPair, exportPublicJwk, jwkThumbprint, signJws, b64u } from '../src/vendor/devicebasedauth/jose.js';
import { ReplayCacheDO } from '../src/vendor/devicebasedauth/replay-do.js';
import { DbaRevocationsDO } from '../src/durable-objects/dba-revocations-do.js';
import { forgetPushedDbaRevocations } from '../src/services/dba-issuer.js';
import { namespace } from './storage.js';
import { setBit } from '../src/vendor/devicebasedauth/status-list.js';
import { grantsNeedVersion2 } from '../src/vendor/devicebasedauth/grants.js';
import { DNS_DEFAULTS } from '../src/vendor/devicebasedauth/dns.js';

let issuers = 0;
const id = prefix => `${prefix}${b64u(crypto.getRandomValues(new Uint8Array(12))).replace(/[^A-Za-z0-9]/g, '').slice(0, 12).padEnd(12, 'x')}`;

/**
 * A fake devicebasedauth.org for tests: a generated P-256 issuer key signs credentials, access
 * tokens, status lists, OIDC ID tokens and webhook events with the vendored issuer code, and
 * `fetch` serves JWKS, the status list, the cronly.org catalog (`catalog`), OIDC discovery, the
 * token endpoint and online `/api/v1/authorize` (answer with `online.answer`/`online.status`;
 * requests land in `online.calls`), and DNS-over-HTTPS answers from `dns` (host name → addresses;
 * names it lacks are NXDOMAIN, and `dns.fail` answers 503). Each instance has its own issuer URL so module-level
 * verifier caches never mix keys between tests.
 */
export async function fakeDbaIssuer() {
  const issuer = `https://dba-${++issuers}-${crypto.randomUUID().slice(0, 8)}.test`;
  const pair = await generateKeyPair(true);
  const issuerKey = { kid: 'test-1', jwk: await crypto.subtle.exportKey('jwk', pair.privateKey) };
  const signer = await issuerSigner(issuerKey);
  const statusUri = `${issuer}/v1/lists/1`;
  let statusBytes = new Uint8Array(64);
  let nextIndex = 0;
  const codes = new Map();
  const calls = [];
  const catalog = [];
  /** @type {{ answer: any, status: number, calls: any[] }} */
  const online = { answer: { allow: true }, status: 200, calls: [] };
  const dns = {};
  forgetPushedDbaRevocations();

  const base = ({ acct, grants, aud = ['cronly.org'], lifetime = 3600 }) => {
    const now = Math.floor(Date.now() / 1000);
    const cid = id('crd_');
    return {
      iss: issuer,
      sub: id('dev_'),
      acct,
      aud,
      cid,
      jti: `${cid}.1`,
      iat: now,
      nbf: now,
      exp: now + lifetime,
      grants,
      status: { status_list: { idx: nextIndex++, uri: statusUri } },
      ver: grantsNeedVersion2(grants) ? 2 : 1
    };
  };

  return {
    issuer, calls, catalog, online, dns,
    /** The issuer's signing key (for envelopes such as leaked-key notices). */
    signer,
    /** Sign a webhook event (spec/events.md at DBA) as the issuer. */
    signEvent(payload) {
      return signJws(
        { typ: 'dba-event+jwt', kid: signer.kid },
        { iss: issuer, aud: 'cronly.org', iat: Math.floor(Date.now() / 1000), jti: `evt_${crypto.randomUUID()}`, ...payload },
        signer.key
      );
    },
    /** Sign a test renewal while preserving the broker-owned device key and cid. */
    signDevice(payload) { return signCredential(payload, signer); },
    /** Approve a broker-owned public key without importing its private key into the issuer. */
    async issueForKey({ publicJwk, acct, grants, aud, lifetime }) {
      const payload = {
        ...base({ acct, grants, aud, lifetime }),
        cnf: { jkt: await jwkThumbprint(publicJwk) },
        device: { name: 'Broker job', kind: 'server', key_protection: 'software' }
      };
      return { credential: await signCredential(payload, signer), payload };
    },
    /** A new device key and a credential for it. */
    async device({ acct, grants, aud, lifetime, device = { name: 'Test laptop', kind: 'cli', key_protection: 'software' } }) {
      const keys = await generateKeyPair(false);
      const publicJwk = await exportPublicJwk(keys.publicKey);
      const payload = { ...base({ acct, grants, aud, lifetime }), cnf: { jkt: await jwkThumbprint(publicJwk) }, device };
      const credential = await signCredential(payload, signer);
      return {
        credential, payload, publicJwk, privateKey: keys.privateKey,
        /** Authorization headers for one request (a fresh single-use proof each call). */
        async headers(method, url, overrides = {}) {
          const proof = await createProof(/** @type {any} */ ({
            privateKey: overrides.privateKey || keys.privateKey,
            publicJwk: overrides.publicJwk || publicJwk,
            method: overrides.method || method,
            url: overrides.url || url,
            credential,
            nonce: overrides.nonce
          }));
          return { Authorization: `DBA ${credential}`, DPoP: proof };
        }
      };
    },
    /** A short-lived bearer access token (no device key). */
    async accessToken({ acct, grants, service }) {
      const serviceFields = service
        ? { svc: service, device: { kind: 'service', name: 'devicebasedauth.org joined view' } }
        : {};
      const payload = { ...base({ acct, grants, lifetime: service ? 300 : 600 }), ...serviceFields };
      return { token: await signAccessToken(payload, signer), payload };
    },
    /** A connector token (spec/credential.md §6d at DBA): what an AI client holds for cronly's /mcp. */
    async connectorToken({ acct, grants, aud = ['cronly.org'], client_id = 'https://claude.ai/oauth/mcp-oauth-client-metadata' }) {
      const payload = {
        ...base({ acct, grants, aud, lifetime: 3600 }),
        svc: 'connector',
        client_id,
        device: { name: 'Claude (connector)', kind: 'connector' }
      };
      return { token: await signConnectorToken(payload, signer), payload };
    },
    revoke(payload) { statusBytes = setBit(statusBytes, payload.status.status_list.idx, 1); },
    /** Simulate the user approving the link at devicebasedauth.org; returns the redirect's code. */
    authorize(authorizationUrl, { acct }) {
      const query = new URL(authorizationUrl).searchParams;
      const code = id('code_');
      codes.set(code, {
        acct,
        nonce: query.get('nonce'),
        client_id: query.get('client_id'),
        redirect_uri: query.get('redirect_uri'),
        challenge: query.get('code_challenge')
      });
      return { code, state: query.get('state') };
    },
    async fetch(input, init = {}) {
      const url = String(input instanceof Request ? input.url : input);
      calls.push(url);
      if (url.startsWith(`${DNS_DEFAULTS.endpoint}?`)) return handleDnsRequest(url, dns);
      if (url === `${issuer}/.well-known/jwks.json`) return Response.json(jwksFor([issuerKey]));
      if (url === statusUri) {
        return new Response(await signStatusList({ uri: statusUri, bytes: statusBytes, issuer }, signer), {
          headers: { 'Content-Type': 'application/statuslist+jwt' }
        });
      }
      // jobs.example is a self-hosted cronly on its own domain.
      const site = ['cronly.org', 'jobs.example'].find(name => url === `${issuer}/api/v1/audiences/${name}`);
      if (site) {
        return Response.json({ name: site, namespace: 'cronly', catalog });
      }
      if (url === `${issuer}/api/v1/authorize`) {
        online.calls.push({ ...JSON.parse(init.body), authorization: init.headers?.Authorization });
        return Response.json(online.answer, { status: online.status });
      }
      if (url === `${issuer}/.well-known/openid-configuration`) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/oauth/authorize`,
          token_endpoint: `${issuer}/oauth/token`,
          jwks_uri: `${issuer}/.well-known/jwks.json`
        });
      }
      if (url === `${issuer}/oauth/token`) return handleTokenExchange(init, { issuer, codes, signer });
      return new Response('not found', { status: 404 });
    }
  };
}

function handleDnsRequest(url, dns) {
  if (dns.fail) return new Response('unavailable', { status: 503 });
  const query = new URL(url).searchParams;
  const v6 = query.get('type') === 'AAAA';
  const name = query.get('name') ?? '';
  const addrs = (dns[name] || []).filter(a => a.includes(':') === v6);
  return Response.json({
    Status: name in dns ? 0 : 3,
    AD: false,
    Answer: addrs.map(data => ({ name, type: v6 ? 28 : 1, TTL: 60, data }))
  });
}

async function handleTokenExchange(init, { issuer, codes, signer }) {
  const form = new URLSearchParams(init.body);
  const grant = codes.get(form.get('code'));
  codes.delete(form.get('code'));
  const verifierBytes = new TextEncoder().encode(form.get('code_verifier') || '');
  const challenge = b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', verifierBytes)));
  if (!grant || grant.client_id !== form.get('client_id') || grant.redirect_uri !== form.get('redirect_uri') || grant.challenge !== challenge) {
    return Response.json({ error: 'invalid_grant' }, { status: 400 });
  }
  const now = Math.floor(Date.now() / 1000);
  const idToken = await signJws(
    { typ: 'JWT', kid: signer.kid },
    { iss: issuer, sub: grant.acct, acct: grant.acct, aud: grant.client_id, iat: now, exp: now + 300, nonce: grant.nonce },
    signer.key
  );
  return Response.json({ id_token: idToken, token_type: 'Bearer', expires_in: 300 });
}

/**
 * The DBA Durable Objects for a test env: revocations, and the shared replay cache (whose
 * vendored client calls `stub.fetch(url, init)`, as Workers stubs allow).
 */
export function dbaObjects(env) {
  const replay = namespace(ReplayCacheDO, env);
  const get = replay.get.bind(replay);
  replay.get = id => {
    const object = get(id);
    return {
      fetch: (input, init) => object.fetch(input instanceof Request ? input : new Request(input, init))
    };
  };
  return { DBA_REVOCATIONS: namespace(DbaRevocationsDO, env), DBA_REPLAY: replay };
}
