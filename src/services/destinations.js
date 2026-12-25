import { isIP } from 'node:net';
import { assert } from '../utils/errors.js';

const BLOCKED_HOSTS = ['localhost', 'cronly.org', 'cloudflare', 'metadata.google.internal'];
const BLOCKED_SUFFIXES = ['.cronly.org', '.localhost', '.local', '.internal', '.cloudflare.com', '.workers.dev'];

const PRIVATE_IPV4_RANGES = [
  [0, 0, 255],
  [10, 0, 255],
  [100, 64, 127],
  [127, 0, 255],
  [169, 254, 254],
  [172, 16, 31],
  [192, 0, 0],
  [192, 168, 168],
  [198, 18, 19]
];

function isPrivateIpv4(host) {
  const [a, b] = host.split('.').map(Number);
  return a >= 224 || PRIVATE_IPV4_RANGES.some(([octet, min, max]) => a === octet && b >= min && b <= max);
}

/** Use one rate bucket for DNS names with or without the root-label dot. */
export function destinationHostname(url) {
  return url.hostname.toLowerCase().replace(/\.$/, '');
}

const ownHost = env => URL.parse(env?.APP_ORIGIN || '')?.hostname;

/**
 * Deny local/private literals, internal hosts and cronly loops on every redirect. Pass the
 * Worker's `env` where a request is about to be sent, so an instance on another domain also
 * refuses to call itself.
 * @param {string} value
 * @param {Record<string, any>} [env]
 */
export function validateDestination(value, env) {
  let url;
  try {
    url = new URL(value);
  } catch {
    assert(false, 'invalid_destination', 'Expected an absolute HTTP URL');
  }
  assert(
    ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password,
    'invalid_destination',
    'Only HTTP(S) URLs without credentials are allowed'
  );
  const host = destinationHostname(url).replace(/^\[|\]$/g, '');
  assert(
    !BLOCKED_HOSTS.includes(host) && host !== ownHost(env) && !BLOCKED_SUFFIXES.some(suffix => host.endsWith(suffix)),
    'blocked_destination',
    'Destination is blocked'
  );
  const ip = isIP(host);
  if (ip === 4) {
    assert(!isPrivateIpv4(host), 'blocked_destination', 'Private or reserved address is blocked');
  } else if (ip === 6) {
    assert(
      /^[23][0-9a-f]{3}:/.test(host) && !host.startsWith('2001:db8:'),
      'blocked_destination',
      'Private or reserved address is blocked'
    );
  } else {
    assert(host.includes('.') && !host.includes(':'), 'blocked_destination', 'Public destination required');
  }
  return url;
}
