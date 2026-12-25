/**
 * cronly's docs manifest, search index and generated reference (devicebasedauth.org
 * todo/interactive_docs.md DX6; task ^docs-manifest). Sources: frontend/openapi.json (from
 * API_ROUTES), PRICES in src/utils/pricing.js, the MCP catalog frontend/mcp/tools.json, error codes
 * collected from src/, docs/concepts/*.md, the runnable examples in docs/examples/ and the Markdown
 * pages in docs/pages/ (rendered to frontend/docs/<name>.html). Links to the other sites' ids resolve through the copies of their
 * manifests in docs/site-manifests/ (refresh with
 * `node ../device-based-auth/scripts/sync-docs-manifests.mjs --site cronly --out docs/site-manifests --root ..`).
 * It also writes frontend/llms-docs.txt and frontend/llms-docs-index.txt for agents. Run
 * `node scripts/docs/build-docs.mjs` after changing any of them; `--check` only reports drift (scripts/docs/build-docs.test.js fails on it).
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDocsSite, collectErrorCodes } from './docs-site.mjs';
import { PRICES } from '../../src/utils/pricing.js';
import { escapeHtml } from '../../frontend/docs-kit/escape.js';
import { firstSentence } from '../../frontend/docs-kit/publish.js';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SITE = 'cronly';

/** What each price in PRICES charges for (docs/business/pricing.md). */
const PRICE_TEXT = {
  run: ['HTTP run', 'run', 'One HTTP run of a job, scheduled, on demand or retried.'],
  hook: ['Webhook surcharge', 'run', 'Added to a run started by a webhook.'],
  change: [
    'Change',
    'change',
    'One change to an action, variable, secret (including key rotation), job, key or trigger.'
  ],
  read: ['API-key read', 'read', 'One read with an API key or device credential; web session reads are free.'],
  readJob: ['Job scanned', 'job', 'Each job an aggregate history read scans, added to the read.'],
  jsActivation: [
    'JavaScript daily activation',
    'action version per UTC day',
    'The first run of each JavaScript action version in a UTC day.'
  ],
  jsCpuMs: [
    'JavaScript CPU',
    'CPU millisecond used',
    'Each millisecond of CPU time Cloudflare reports for a JavaScript run, rounded up per run. ' +
      'The whole limit is held first. If no time is reported, the time the run took is charged, up to the hold.'
  ],
  jsCpuOverrun: [
    'JavaScript CPU overrun hold',
    'run',
    'Held on top of the CPU limit, because Cloudflare can let a run go about 2 seconds past it. ' +
      'Only the time used is charged.'
  ],
  jsCpuMinimum: ['JavaScript CPU minimum', 'run', 'The least a JavaScript run pays for CPU time, which covers its first 100 ms.'],
  jsSubrequest: [
    'JavaScript subrequest',
    'allowed subrequest',
    'Each subrequest a JavaScript action is allowed, per run.'
  ],
  proseBase: [
    'Prose request',
    'request',
    "One prose request (to-cron, ask or change); the model is paid by the user's provider link or devicebasedauth.org balance."
  ],
  dbaRequest: [
    'devicebasedauth.org verification',
    'verification',
    'Added to a read or run authorized by a devicebasedauth.org credential.'
  ],
  dbaJob: [
    'Job access step',
    'step',
    "Setting up, checking or renewing a job's or prose's devicebasedauth.org access."
  ],
  dbaJobProof: ['Job proof', 'run', 'Added to a run of a job that acts with its own devicebasedauth.org credential.'],
  dbaDecision: [
    'Online decision',
    'decision',
    'One devicebasedauth.org online decision (step-up, gate or use limit), allowed or not.'
  ],
  dbaLink: [
    'devicebasedauth.org link',
    'link',
    'Linking a devicebasedauth.org account (first link charged on verified activation; later links at start; unlink free).'
  ],
  oneShot: [
    'One-shot schedule or cancellation',
    'one-shot',
    'Scheduling or cancelling a single future UTC execution (execution itself is reserved separately when due).'
  ],
  siteEvent: [
    'Site event',
    'event',
    "One run.finished or run.failed event sent to devicebasedauth.org, with the owner's consent."
  ],
  accountEvent: [
    'Account event',
    'event',
    'One balance.low or account.link_removed event sent to devicebasedauth.org, with consent.'
  ],
  dbaUnattendedCheck: [
    'Unattended creator check',
    'run',
    'Added to scheduled, webhook and retry runs attributed to a devicebasedauth.org credential.'
  ]
};

/** The price an operation's scope is charged at with an API key or device credential. */
const SCOPE_PRICES = { read: 'read', run: 'run', change: 'change', prose: 'proseBase', 'secrets:write': 'change' };
/** Concepts each operation uses, by path prefix. */
const OPERATION_CONCEPTS = /** @type {Array<[RegExp, string]>} */ ([
  [/^\/api\/jobs/, 'job'],
  [/^\/api\/actions/, 'action'],
  [/^\/api\/runs/, 'run'],
  [/^\/hook\/|\/triggers/, 'trigger'],
  [/^\/api\/(prose|changes)/, 'prose'],
  [/^\/api\/keys/, 'api-key'],
  [/^\/api\/(variables|secrets)/, 'variable'],
  [/^\/api\/cron\/explain/, 'schedule']
]);

function operationEntries() {
  const spec = JSON.parse(readFileSync(join(ROOT, 'frontend/openapi.json'), 'utf8'));
  const entries = [];
  for (const [path, methods] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(methods)) {
      const access = String(op['x-access']);
      const price = SCOPE_PRICES[access];
      const concepts = OPERATION_CONCEPTS.filter(([pattern]) => pattern.test(path)).map(
        ([, slug]) => `${SITE}:concept/${slug}`
      );
      const uses = [...(price ? [`${SITE}:price/${price}`] : []), ...concepts];
      entries.push({
        id: `${SITE}:op/${op.operationId}`,
        kind: 'operation',
        site: SITE,
        title: `${method.toUpperCase()} ${path}`,
        summary: firstSentence(
          `${op.description || op.summary} (${access === 'public' ? 'public' : `access: ${access}`}).`
        ),
        url: `/docs/api/operations.html#${op.operationId}`,
        status: 'stable',
        method: method.toUpperCase(),
        path,
        access,
        billable: price ? `${SITE}:price/${price}` : null,
        links: uses.length ? { uses } : {},
        facets: { runnable: true }
      });
    }
  }
  return entries;
}

function priceEntries() {
  return Object.entries(PRICES).map(([key, microdollars]) => {
    const [title, unit, text] = PRICE_TEXT[key] || [key, 'use', `The ${key} price.`];
    return {
      id: `${SITE}:price/${key}`,
      kind: 'price',
      site: SITE,
      title,
      summary: text,
      url: `/docs/api/prices.html#${key}`,
      status: 'stable',
      microdollars,
      links: {},
      _render: { unit }
    };
  });
}

function toolEntries() {
  const catalog = JSON.parse(readFileSync(join(ROOT, 'frontend/mcp/tools.json'), 'utf8'));
  return catalog.tools.map(tool => ({
    id: `${SITE}:tool/${tool.name}`,
    kind: 'tool',
    site: SITE,
    title: tool.title || tool.name,
    summary: firstSentence(tool.description),
    url: `/docs/api/tools.html#${tool.name}`,
    status: 'stable',
    links: {},
    _render: { annotations: tool.annotations }
  }));
}

const sourceFiles = dir =>
  readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'vendor' || name === 'node_modules' ? [] : sourceFiles(path);
    return /\.js$/.test(name) && !/\.test\.js$/.test(name) ? [path] : [];
  });

function errorEntries() {
  const codes = collectErrorCodes(sourceFiles(join(ROOT, 'src')));
  return [...codes.values()].map(({ code, status, message }) => ({
    id: `${SITE}:error/${code}`,
    kind: 'error',
    site: SITE,
    title: code,
    summary: message ? firstSentence(`For example: ${message}`) : `HTTP ${status} with code ${code}.`,
    url: `/docs/api/errors.html#${code}`,
    status: 'stable',
    http_status: status,
    links: {}
  }));
}

/** Pages in cronly's look. */
function layout({ title, description, body }) {
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" ` +
    `content="width=device-width,initial-scale=1"><meta name="description" content="${escapeHtml(description)}` +
    `"><title>${escapeHtml(title)}` +
    ` — cronly</title><link rel="icon" href="/logo.jpeg"><link rel="stylesheet" href="/css/site.css"><link ` +
    `rel="stylesheet" href="/docs-kit/kit.css"></head><body><header><div class="topbar"><a class="brand" ` +
    `href="/"><img src="/logo.jpeg" alt="cronly"></a><nav><a href="/pricing.html">Pricing</a><a ` +
    `href="/docs/index.html">Docs</a><a class="button secondary" href="/app.html">Workspace</a></nav></div>` +
    `</header><main class="legal">\n<!-- Generated by scripts/docs/build-docs.mjs; do not edit. -->\n${body}` +
    `\n</main><footer class="public-footer"><a href="/">cronly</a><a href="/docs/agents.html">Agents</a><a ` +
    `href="/openapi.json">OpenAPI</a><a href="/terms.html">Terms</a><a href="/privacy.html">Privacy</a>` +
    `</footer><script type="module" src="/js/docs-search.js"></script></body></html>\n`
  );
}

/** Build cronly's docs in memory. */
export function buildDocs() {
  return buildDocsSite({
    root: ROOT,
    site: SITE,
    origin: 'https://cronly.org',
    siblings: ['https://devicebasedauth.org', 'https://hashbin.org', 'https://subetha.us'],
    synonyms: {
      cron: ['schedule', 'job'],
      schedule: ['cron', 'job'],
      'api key': ['token', 'scope'],
      webhook: ['hook', 'trigger'],
      money: ['balance', 'price', 'microdollars'],
      cost: ['price', 'microdollars']
    },
    entries: [...operationEntries(), ...priceEntries(), ...toolEntries(), ...errorEntries()],
    conceptsDir: 'docs/concepts',
    pagesDir: 'docs/pages',
    examplesDir: 'docs/examples',
    siblingManifestsDir: 'docs/site-manifests',
    layout,
    llmsDocs: {
      path: 'frontend/llms-docs.txt',
      name: 'cronly.org',
      index: { path: 'frontend/llms-docs-index.txt', url: '/llms-docs-index.txt' }
    }
  });
}

/** Directories the build owns: a file in them it no longer makes is stale. */
const OWNED = ['frontend/docs/api', 'frontend/docs/concepts', 'frontend/docs/examples'];
const OWNED_FILES = /^frontend\/docs\/(manifest(-[a-z0-9-]+)?|search-index(-\d+)?)\.json$/;

/** Differences between a build and the files on disk. */
export function driftProblems(files) {
  const problems = [];
  for (const [path, content] of files)
    if (!existsSync(join(ROOT, path)) || readFileSync(join(ROOT, path), 'utf8') !== content)
      problems.push(`${path} is out of date`);
  const onDisk = [
    ...OWNED.flatMap(dir =>
      existsSync(join(ROOT, dir)) ? readdirSync(join(ROOT, dir)).map(name => `${dir}/${name}`) : []
    ),
    ...readdirSync(join(ROOT, 'frontend/docs'))
      .map(name => `frontend/docs/${name}`)
      .filter(path => OWNED_FILES.test(path))
  ];
  for (const path of onDisk) if (!files.has(path)) problems.push(`${path} is no longer generated`);
  return problems;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { files, problems } = await buildDocs();
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  if (process.argv.includes('--check')) {
    const drift = driftProblems(files);
    if (drift.length) {
      console.error(`${drift.join('\n')}\nRun node scripts/docs/build-docs.mjs`);
      process.exit(1);
    }
    console.log('docs are up to date');
  } else {
    for (const path of driftProblems(files)
      .filter(problem => problem.endsWith('no longer generated'))
      .map(problem => problem.split(' ')[0]))
      rmSync(join(ROOT, path));
    for (const [path, content] of files) {
      mkdirSync(dirname(join(ROOT, path)), { recursive: true });
      writeFileSync(join(ROOT, path), content);
    }
    console.log(`wrote ${files.size} docs files`);
  }
}
