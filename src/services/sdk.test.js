import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { it, expect, vi } from 'vitest';

const releasePath = '/sdk/v1.0.0/cronly.js';
const releaseIntegrity = 'sha384-ttAOsc8gZqEbck0nbPidgwrgFR87NwYuaWAAo6zouhkJezxzjlk+e72P3v+4U9t0';
const asset = path => readFileSync(new URL(`../../frontend${path}`, import.meta.url));

it('keeps the 1.0.0 release and both legacy URLs byte-for-byte stable', () => {
  const release = asset(releasePath);
  expect(`sha384-${createHash('sha384').update(release).digest('base64')}`).toBe(releaseIntegrity);
  expect(asset('/sdk/v1/cronly.js').equals(release)).toBe(true);
  expect(asset('/sdk/cronly.js').equals(release)).toBe(true);
});

it('advertises the exact release and matching integrity in the manifest and guide', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../frontend/sdk/integrity.json', import.meta.url), 'utf8'));
  expect(manifest).toEqual({ version: '1.0.0', path: releasePath, integrity: releaseIntegrity });
  const guide = asset('/docs/agents.html').toString();
  expect(guide).toContain(`https://cronly.org${releasePath}`);
  expect(guide).toContain(releaseIntegrity);
});

it('gives the browser SDK only job-trigger authority', async () => {
  const sandbox = { document: { currentScript: { src: `https://cronly.org${releasePath}` } }, URL, fetch: vi.fn(async () => Response.json({ reserved_microdollars: 55 })) };
  runInNewContext(asset(releasePath).toString(), sandbox);
  await sandbox.cronly.trigger('tk_abc.def', { message: 'hello' });
  expect(sandbox.fetch.mock.calls[0][0]).toBe('https://cronly.org/hook/tk_abc.def');
  expect(sandbox.fetch.mock.calls[0][1].credentials).toBe('omit');
  expect(sandbox.fetch.mock.calls[0][1].headers).not.toHaveProperty('Authorization');
  await expect(sandbox.cronly.trigger('crk_abc.def')).rejects.toThrow('trigger token');
});
