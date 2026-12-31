/**
 * The request that posts an operator alert to `ALERT_WEBHOOK_URL`. A SubEtha topic
 * (`https://subetha.us/@you/alerts?auth=…`) shows the body as the message, so it gets plain text
 * with a title and a priority from 1 to 5; anything else gets `json`.
 */
export function alertRequest(webhook, { title, text, priority, json }) {
  const url = new URL(webhook);
  if (url.hostname !== 'subetha.us') return [webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(json) }];
  url.searchParams.set('title', title);
  url.searchParams.set('priority', String(priority));
  return [url.href, { method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: text.slice(0, 1000) }];
}
