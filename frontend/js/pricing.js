import { escapeHtml as e, dollars as usd } from './api.js';

const response = await fetch('/api/public/config');
const { prices: p, costs: c } = await response.json();

const rows = [
  ['HTTP run', `${p.run} µ$`, `≤ ${c.run} µ$`],
  ['Webhook run', `${p.run + p.hook} µ$`, `≤ ${c.hook} µ$`],
  ['Definition, key or trigger change', `${p.change} µ$`, `≤ ${c.change} µ$`],
  [
    'API-key read',
    `${p.read} µ$ base; aggregate history adds ${p.readJob} µ$ per job scanned`,
    `≤ ${c.read} µ$`
  ],
  ['Browser reads, cron explanations, quotes and dry runs', 'Free, rate-limited', 'Bounded fixed operating cost'],
  [
    'JavaScript run',
    `${p.run} µ$ + ceil(${p.jsCpuMs} × CPU-ms used), at least ${p.jsCpuMinimum} µ$, + ${p.jsSubrequest} µ$ per allowed subrequest`,
    'Base + CPU time used + gateway limit'
  ],
  [
    'JavaScript daily activation',
    `${p.jsActivation} µ$ per action version, first use each UTC day`,
    '2,000 µ$ provider charge'
  ],
  [
    'Prose',
    `${p.proseBase} µ$ per request; the model and devicebasedauth.org's broker fee are paid by your provider link or DBA balance`,
    `≤ ${c.prose} µ$ (holds, account reads, signing)`
  ],
  [
    'devicebasedauth.org device key or token',
    `+${p.dbaRequest} µ$ on each read and first-attempt run it makes, and per latency challenge it answered`,
    `≤ ${c.dba_request} µ$ to verify the credential`
  ],
  [
    'devicebasedauth.org online decision (step-up, gates, use limits)',
    `${p.dbaDecision} µ$ per decision, allowed or not`,
    `≤ ${c.dba_decision} µ$, including DBA's charge`
  ],
  [
    'Linking devicebasedauth.org',
    `${p.dbaLink} µ$ (first link charged on verified activation; later links at start; unlink free)`,
    `≤ ${c.dba_link} µ$, including DBA's sign-in charge`
  ],
  [
    'One-shot schedule or cancellation',
    `${p.oneShot} µ$ (execution reserved separately when due)`,
    `≤ ${c.one_shot} µ$`
  ]
];

const bodyRows = rows.map(row => `<tr>${row.map(value => `<td>${e(value)}</td>`).join('')}</tr>`).join('');
/** @type {HTMLElement} */ (document.querySelector('#price-table')).innerHTML = `<table>
    <thead><tr><th>Operation</th><th>Your price</th><th>Estimated worst-case cost</th></tr></thead>
    <tbody>${bodyRows}</tbody>
  </table>
  <p class="note">An hourly HTTP job is approximately ${e(usd(p.run * 720))} per 30 days; an every-minute job is
    approximately ${e(usd(p.run * 43200))}. JavaScript holds the daily activation maximum each run, releasing it
    after activation is already covered. It also holds CPU time for the action's limit and ${e(usd(p.jsCpuOverrun))} more,
    because Cloudflare can let a run go about 2 seconds past its limit. You are charged for the time it reports.
    Now and then it reports none, and you are charged for the time the run took, up to the hold.</p>`;
