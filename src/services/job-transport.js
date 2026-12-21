import { assert } from '../utils/errors.js';

const SITES = ['hashbin.org', 'cronly.org', 'subetha.us'];
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

function isCleanCanonicalHttps(url) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password;
}

function isLoopbackOrigin(origin) {
  return (
    origin.protocol === 'http:' &&
    LOOPBACK_HOSTS.includes(origin.hostname) &&
    !origin.username &&
    !origin.password &&
    origin.pathname === '/' &&
    !origin.search &&
    !origin.hash
  );
}

function parseLocalSiblingOrigins(raw) {
  let mapping;
  try {
    mapping = JSON.parse(raw);
  } catch {
    /* Refuse below. */
  }
  const invalid = () => assert(false, 'invalid_local_transport', 'Configure all three distinct loopback sibling origins', 503);
  if (
    !mapping ||
    typeof mapping !== 'object' ||
    Array.isArray(mapping) ||
    Object.keys(mapping).length !== SITES.length ||
    !SITES.every(site => typeof mapping[site] === 'string')
  ) {
    invalid();
  }
  const origins = SITES.map(site => {
    let origin;
    try {
      origin = new URL(mapping[site]);
    } catch {
      invalid();
    }
    if (!isLoopbackOrigin(origin)) invalid();
    return origin.origin;
  });
  if (new Set(origins).size !== SITES.length) invalid();
  return origins;
}

/** Only the real local four-site stack maps canonical audiences to exact loopback origins. */
export function jobTransportUrl(env, value) {
  const url = new URL(value);
  if (env.ENVIRONMENT !== 'local' || !env.LOCAL_JOINED_ORIGINS) return url.href;
  if (url.hostname === 'devicebasedauth.org' && isCleanCanonicalHttps(url)) return localIssuer(env, url);
  assert(
    isCleanCanonicalHttps(url) && ['hashbin.org', 'subetha.us'].includes(url.hostname),
    'invalid_job_destination',
    'Local job transport requires a canonical sibling audience',
    403
  );
  const origins = parseLocalSiblingOrigins(env.LOCAL_JOINED_ORIGINS);
  return `${origins[SITES.indexOf(url.hostname)]}${url.pathname}${url.search}`;
}

/** Local DBA is the configured issuer (DBA_ISSUER), when it is a loopback origin. */
function localIssuer(env, url) {
  let issuer;
  try {
    issuer = new URL(env.DBA_ISSUER);
  } catch {
    /* Refused below. */
  }
  assert(
    issuer &&
      issuer.protocol === 'http:' &&
      LOOPBACK_HOSTS.includes(issuer.hostname) &&
      !issuer.username &&
      !issuer.password &&
      issuer.pathname === '/',
    'invalid_local_transport',
    'Local devicebasedauth.org transport needs a loopback DBA_ISSUER',
    503
  );
  return `${issuer.origin}${url.pathname}${url.search}`;
}

/** Convert only this audience's exact local absolute redirects back to canonical destinations. */
export function jobRedirectUrl(env, current, location) {
  const canonical = new URL(current);
  const target = new URL(location, canonical);
  const transport = new URL(jobTransportUrl(env, current));
  if (transport.origin !== canonical.origin && target.origin === transport.origin && !target.username && !target.password) {
    return `${canonical.origin}${target.pathname}${target.search}`;
  }
  return target.href;
}
