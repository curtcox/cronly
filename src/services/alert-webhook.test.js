import { expect, it } from 'vitest';
import { alertRequest } from './alert-webhook.js';

const alert = { title: 'Backups stale', text: 'No snapshot in 48h', priority: 5, json: { text: 'Backups stale: no snapshot in 48h' } };

it('posts JSON to a Slack or Discord style webhook, unchanged', () => {
  const [url, init] = alertRequest('https://hooks.example/abc', alert);
  expect(url).toBe('https://hooks.example/abc');
  expect(JSON.parse(init.body)).toEqual(alert.json);
});

it('posts readable text with a title and priority to a SubEtha topic, keeping its token', () => {
  const [url, init] = alertRequest('https://subetha.us/@me/alerts?auth=c2VjcmV0', { ...alert, text: 'é'.repeat(5000) });
  const parsed = new URL(url);
  expect(parsed.pathname).toBe('/@me/alerts');
  expect(Object.fromEntries(parsed.searchParams)).toEqual({ auth: 'c2VjcmV0', title: 'Backups stale', priority: '5' });
  expect(init.headers['Content-Type']).toMatch(/^text\/plain/);
  expect(new TextEncoder().encode(init.body).length).toBeLessThan(4096); // SubEtha's message limit
});
