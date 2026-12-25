import { expect, it, vi } from 'vitest';
import { costBraked } from './cost-brake.js';

const monitor = status => ({ idFromName: id => id, get: () => ({ fetch: vi.fn(async () => Response.json(status)) }) });

it('stops spending without a safety monitor everywhere except local mode', async () => {
  expect(await costBraked({ ENVIRONMENT: 'production' })).toBe(true);
  expect(await costBraked({})).toBe(true);
  expect(await costBraked({ ENVIRONMENT: 'local' })).toBe(false);
});

it('follows the hard stop and the monitor, and reads an unclear report as stopped', async () => {
  expect(await costBraked({ ENVIRONMENT: 'local', COST_SAFETY_HARD_STOP: 'true' })).toBe(true);
  expect(await costBraked({ SAFETY: monitor({ brake: false }) })).toBe(false);
  expect(await costBraked({ SAFETY: monitor({ brake: true }) })).toBe(true);
  expect(await costBraked({ SAFETY: monitor({}) })).toBe(true);
});
