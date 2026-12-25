import { expect, it } from 'vitest';
import { destinationHostname, validateDestination } from './destinations.js';

it('canonicalizes destination buckets without changing request origins or ports', () => {
  const url = validateDestination('https://EXAMPLE.com.:8443/path?q=value');
  expect(destinationHostname(url)).toBe('example.com');
  expect(url.href).toBe('https://example.com.:8443/path?q=value');
  expect(destinationHostname(validateDestination('http://example.com/'))).toBe('example.com');
  expect(destinationHostname(validateDestination('https://[2606:4700:4700::1111]/'))).toBe('[2606:4700:4700::1111]');
});

for (const host of ['cronly.org', 'hooks.cronly.org', 'localhost', 'metadata.google.internal', 'tenant.workers.dev']) {
  it(`keeps ${host} blocked with the DNS root-label dot`, () => {
    expect(() => validateDestination(`https://${host}./`)).toThrow(expect.objectContaining({ code: 'blocked_destination' }));
  });
}

it('refuses calls an instance on another domain makes to itself', () => {
  const env = { APP_ORIGIN: 'https://jobs.example' };
  expect(() => validateDestination('https://jobs.example/hook/x', env)).toThrow('Destination is blocked');
  expect(validateDestination('https://api.jobs.example/', env).hostname).toBe('api.jobs.example');
});
