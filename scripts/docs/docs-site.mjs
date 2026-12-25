/**
 * Builds this site's share of the four sites' federated docs (devicebasedauth.org
 * todo/interactive_docs.md DX6, spec/docs-manifest.md): the dba-docs/1 manifest, the search index,
 * generated reference pages (operations, errors, prices, MCP tools) and concept pages. The formats
 * come from the vendored docs kit (frontend/docs-kit/, `node ../device-based-auth/scripts/sync-docs-kit.mjs`),
 * so this file only gathers sources and renders pages. It began as the same file in hashbin and
 * cronly; cronly's adds Markdown pages, links to the other sites' ids through copies of their
 * manifests, and the llms docs (all optional, so hashbin can take it back unchanged). The site's
 * sources are in build-docs.mjs. Nothing is written here: the caller writes or compares.
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import * as ids from '../../frontend/docs-kit/ids.js';
import * as manifest from '../../frontend/docs-kit/manifest.js';
import * as publish from '../../frontend/docs-kit/publish.js';
import * as frontMatter from '../../frontend/docs-kit/front-matter.js';
import * as markdown from '../../frontend/docs-kit/markdown.js';
import * as escape from '../../frontend/docs-kit/escape.js';

/** The vendored kit's modules, and its version from the release's integrity list. */
function loadKit() {
  const integrity = JSON.parse(
    readFileSync(new URL('../../frontend/docs-kit/integrity.json', import.meta.url), 'utf8')
  );
  return { ...ids, ...manifest, ...publish, ...frontMatter, ...markdown, ...escape, version: integrity.version };
}

const LIST_PAGES = {
  operation: ['operations', 'Operations', 'Every API route, its access and its price.'],
  error: ['errors', 'Error codes', 'Error codes the API returns, with their HTTP status.'],
  price: ['prices', 'Prices', 'Every priced action, in integer micro-dollars (µ$).'],
  tool: ['tools', 'MCP tools', 'Every tool on the MCP server.']
};
const PACK_BYTES = 52 * 1024;

function readMarkdownFiles(kit, dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(name => name.endsWith('.md') && name !== 'README.md')
    .sort()
    .map(name => ({
      name,
      slug: name.replace(/\.md$/, ''),
      ...kit.splitFrontMatter(readFileSync(join(dir, name), 'utf8'), name)
    }));
}

function collectEntryLinks(kit, data) {
  const links = {};
  for (const type of kit.LINK_TYPES) {
    if (Array.isArray(data.links?.[type]) && data.links[type].length) {
      links[type] = [...data.links[type]];
    }
  }
  return links;
}

/** Concept entries from docs/concepts/*.md (spec/docs-manifest.md §4.2). */
function loadConcepts(kit, dir, site) {
  return readMarkdownFiles(kit, dir).map(({ name, slug, data, body }) => ({
    id: kit.makeId(site, 'concept', slug),
    kind: 'concept',
    site,
    title: String(data.title || slug),
    summary: String(data.summary || ''),
    url: `/docs/concepts/${slug}.html`,
    status: data.status || 'stable',
    links: collectEntryLinks(kit, data),
    _render: { body, file: name }
  }));
}

/** Guide entries from hand-written pages that carry a dba-docs block (§4.1). */
function loadGuides(kit, dir, site, urlFor) {
  const entries = [];
  const pages = [];
  for (const name of existsSync(dir)
    ? readdirSync(dir)
        .filter(file => file.endsWith('.html'))
        .sort()
    : []) {
    const page = kit.readHtmlPage(readFileSync(join(dir, name), 'utf8'), name);
    pages.push({ ...page, file: name });
    if (!page.meta) continue;
    if (kit.parseId(page.meta.id)?.site !== site)
      throw new Error(`${name}: dba-docs id ${page.meta.id} is not a ${site} id`);
    entries.push({
      id: page.meta.id,
      kind: kit.parseId(page.meta.id).kind,
      site,
      title: page.meta.title || page.title,
      summary: page.meta.summary || page.description,
      url: urlFor(name),
      status: page.meta.status || 'stable',
      links: page.meta.links || {},
      _render: { page }
    });
  }
  return { entries, pages };
}

/**
 * Guide entries from Markdown pages (docs/pages/*.md, plan Q5): front matter `id` (this site's
 * guide id), `title`, `summary`, optional `lead`, `search` (true puts the search box on the page),
 * `status` and `links`. `name.md` becomes /docs/name.html; the body is rendered after the
 * reference pages are packed, so its id links point at their final anchors.
 */
function loadMarkdownPages(kit, dir, site) {
  return readMarkdownFiles(kit, dir).map(({ name, slug, data, body }) => {
    const parsed = kit.parseId(data.id);
    if (!parsed || parsed.site !== site || parsed.kind !== 'guide') {
      throw new Error(`${name}: id ${data.id} is not a ${site} guide id`);
    }
    return {
      id: data.id,
      kind: 'guide',
      site,
      title: String(data.title || slug),
      summary: String(data.summary || ''),
      url: `/docs/${slug}.html`,
      status: data.status || 'stable',
      links: collectEntryLinks(kit, data),
      _render: {
        body,
        file: name,
        lead: data.lead ? String(data.lead) : '',
        search: data.search === true,
        markdown: true
      }
    };
  });
}

/** The other sites' manifests copied into the repo (sync-docs-manifests.mjs --site), one per file or shard. */
function loadSiblingManifests(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(name => name.endsWith('.json'))
    .sort()
    .map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')));
}

/** Ids written as Markdown link targets in a body. */
const bodyIds = body =>
  [...body.matchAll(/\]\(((?:dba|hashbin|cronly|subetha|x):[a-z]+\/[^)\s]+)\)/g)].map(match => match[1]);

const fact = (term, html) => `<dt>${term}</dt><dd>${html}</dd>`;

function operationPrice(entry, link) {
  if (entry.billable) return link(entry.billable);
  return entry._render?.billable ? 'Billable (priced by what it does)' : 'Free';
}

/** The facts each kind of entry lists under its summary. */
const FACTS = {
  operation: (kit, entry, link) => [
    fact('Access', kit.escapeHtml(entry.access === 'public' ? 'Public: no sign-in.' : `${entry.access}`)),
    fact('Price', operationPrice(entry, link)),
    fact('ID', `<code>${kit.escapeHtml(kit.slugOf(entry.id))}</code>`)
  ],
  error: (kit, entry) => [fact('HTTP', kit.escapeHtml(entry.http_status))],
  price: (kit, entry) => [
    fact('Price', `${kit.escapeHtml(entry.microdollars)} µ$ per ${kit.escapeHtml(entry._render?.unit || 'use')}`)
  ],
  tool(_kit, entry) {
    const hints = entry._render?.annotations;
    if (!hints) return [];
    const effect = hints.readOnlyHint ? 'Read-only' : 'Changes state';
    return [fact('Effect', `${effect}${hints.destructiveHint ? ', destructive' : ''}`)];
  }
};

/** Ids an entry links to, and ids that link to it. */
const linkedIds = entry => ({
  related: [...(entry.links?.uses || []), ...(entry.links?.see_also || [])],
  used: entry.links?.used_by || []
});

/** One entry's section on a generated reference page. */
function section(kit, entry, link) {
  const { escapeHtml: esc } = kit;
  const facts = FACTS[entry.kind]?.(kit, entry, link) || [];
  const name = entry.kind === 'operation' ? `${esc(entry.method)} ${esc(entry.path)}` : esc(kit.slugOf(entry.id));
  const { related, used } = linkedIds(entry);
  return [
    `<section id="${esc(entry.url.split('#')[1])}" data-ref="${esc(entry.id)}">`,
    `<h2><code>${name}</code></h2>`,
    `<p>${esc(entry.summary)}</p>`,
    entry._render?.detail ? `<p>${esc(entry._render.detail)}</p>` : '',
    `<dl class="docs-facts">${facts.join('')}</dl>`,
    related.length ? `<p>Related: ${related.map(link).join(', ')}</p>` : '',
    used.length ? `<p>Used by: ${used.map(link).join(', ')}</p>` : '',
    '</section>'
  ].join('');
}

/** Split one kind's entries into numbered pages under the size limit, and point each entry's url at its page. */
function packEntries(site, list, name) {
  const { kit, link } = site;
  /** @type {any[][]} */
  const packs = [];
  let pack = [];
  let bytes = 0;
  for (const entry of list) {
    const size = section(kit, entry, link).length + 200;
    if (!packs.length || (pack.length && bytes + size > PACK_BYTES)) {
      pack = [];
      packs.push(pack);
      bytes = 0;
    }
    pack.push(entry);
    bytes += size;
  }
  if (!packs.length) packs.push(pack);
  const pageName = n => (n === 0 ? name : `${name}-${n + 1}`);
  packs.forEach((pack, n) => {
    for (const entry of pack) entry.url = `/docs/api/${pageName(n)}.html#${entry._anchor || kit.slugOf(entry.id)}`;
  });
  return { packs, pageName };
}

function partLinks(packs, current, pageName) {
  if (packs.length < 2) return '';
  const parts = packs.map((_, i) =>
    i === current ? `<strong>${i + 1}</strong>` : `<a href="${pageName(i)}.html">${i + 1}</a>`
  );
  return `<p>Parts: ${parts.join(' ')}</p>`;
}

/** A card on an index page. */
const card = (href, title, note, summary) => `<li><a href="${href}">${title}</a>${note}<br>${summary}</li>`;
const countNote = count => ` <span class="muted">(${count})</span>`;

/** Reference pages, one group per kind, and their index. */
function referencePages(site) {
  const { kit, entries, concepts, page, link } = site;
  const { escapeHtml: esc } = kit;
  const index = [];
  // Every url must be set before any page renders a link to it.
  for (const [kind, [name, title, summary]] of Object.entries(LIST_PAGES)) {
    const list = entries.filter(entry => entry.kind === kind).sort((a, b) => a.id.localeCompare(b.id));
    if (list.length) index.push({ name, title, summary, count: list.length, ...packEntries(site, list, name) });
  }
  for (const { title, summary, packs, pageName } of index) {
    packs.forEach((pack, n) => {
      const partTitle = packs.length > 1 ? `${title} (${n + 1} of ${packs.length})` : title;
      page(
        `/docs/api/${pageName(n)}.html`,
        `${partTitle} — API reference`,
        summary,
        `<h1>${esc(partTitle)}</h1>\n<p class="lead">${esc(summary)} Generated from the source; ` +
          `see <a href="/docs/api/">the reference index</a>.</p>\n${partLinks(packs, n, pageName)}\n` +
          pack.map(entry => section(kit, entry, link)).join('\n')
      );
    });
  }
  const cards = index.map(group => card(`${group.name}.html`, esc(group.title), countNote(group.count), esc(group.summary)));
  if (concepts.length) {
    cards.push(card('/docs/concepts/', 'Concepts', countNote(concepts.length), 'Each idea, explained once.'));
  }
  page(
    '/docs/api/index.html',
    'API reference',
    'Every operation, error code, price and MCP tool, generated from the source.',
    `<h1>API reference</h1>\n<p class="lead">Generated from the route table, the prices and the tool catalog, ` +
      `so it cannot list something that does not exist. Search covers these and the docs of devicebasedauth.org ` +
      `and its sibling sites.</p>\n<div id="docs-search" data-docs-search></div>\n<ul class="docs-cards">` +
      `${cards.join('')}</ul>`
  );
}

/** Concept pages and their index. Returns each concept's headings for the search records. */
function conceptPages(site) {
  const { kit, concepts, page, link, urlOf } = site;
  const { escapeHtml: esc } = kit;
  const headings = new Map();
  const links = (title, ids) =>
    ids.length ? `<h2>${title}</h2><ul>${ids.map(id => `<li>${link(id)}</li>`).join('')}</ul>` : '';
  for (const entry of concepts) {
    const rendered = kit.renderMarkdown(entry._render.body, { resolve: id => urlOf(id) || null, headingOffset: 1 });
    headings.set(
      entry.id,
      rendered.headings.map(heading => heading.text)
    );
    const { related, used } = linkedIds(entry);
    page(
      entry.url,
      entry.title,
      entry.summary,
      `<h1>${esc(entry.title)}</h1>\n<p class="lead">${esc(entry.summary)}</p>\n${rendered.html}\n` +
        links('Related', related) +
        links('Used by', used)
    );
  }
  if (concepts.length) {
    const cards = [...concepts]
      .sort((a, b) => a.title.localeCompare(b.title))
      .map(entry => card(esc(entry.url.split('/').pop()), esc(entry.title), '', esc(entry.summary)));
    page(
      '/docs/concepts/index.html',
      'Concepts',
      'Each idea, explained once.',
      `<h1>Concepts</h1>\n<p class="lead">Each idea, explained once, with its rules and the operations that use it.</p>\n` +
        `<ul class="docs-cards">${cards.join('')}</ul>`
    );
  }
  return headings;
}

/** Markdown pages: rendered into the site's layout, then read back like a hand-written page so search gets one record per section. */
function markdownSitePages(site) {
  const { kit, config, files, out, markdownPages, urlOf } = site;
  const { escapeHtml: esc } = kit;
  for (const entry of markdownPages) {
    const { body, lead, search } = entry._render;
    const rendered = kit.renderMarkdown(body, { resolve: id => urlOf(id) || null });
    const searchBox = search ? '<div data-docs-search></div>\n' : '';
    const html = config.layout({
      title: entry.title,
      description: entry.summary,
      path: entry.url,
      body: `<h1>${esc(entry.title)}</h1>\n${searchBox}${lead ? `<p class="lead">${esc(lead)}</p>\n` : ''}${rendered.html}`
    });
    entry._render.page = kit.readHtmlPage(html, entry._render.file);
    files.set(`${out}${entry.url.slice('/docs'.length)}`, html);
  }
}

/**
 * Example pages and the JSON bundles the runner loads. The runner is not enabled for this site,
 * so the pages are static: the cells and what CI saw, without Run or Preview.
 */
function examplePages(site) {
  const { kit, examplesKit, examples, config, files, out, page, resolve, urlOf } = site;
  if (!examples.length) return;
  const { escapeHtml: esc } = kit;
  for (const entry of examples) {
    const slug = kit.slugOf(entry.id);
    files.set(
      `${out}/examples/${slug}.html`,
      config.layout({
        title: entry.title,
        description: entry.summary,
        path: entry.url,
        body: examplesKit.examplePage(entry, { resolve, url: urlOf })
      })
    );
    files.set(`${out}/examples/${slug}.json`, `${JSON.stringify(examplesKit.exampleBundle(entry))}\n`);
  }
  const cards = examples.map(entry => {
    const note = entry.status === 'not_live' ? ' <span class="muted">(not live)</span>' : '';
    return card(esc(entry.url.split('/').pop()), esc(entry.title), note, esc(entry.summary));
  });
  page(
    '/docs/examples/index.html',
    'Examples',
    'Examples, each run in CI before it is published.',
    `<h1>Examples</h1>\n<p class="lead">Every example runs in CI on the local stack before it is published. ` +
      `Each page shows its steps and what the recorded run saw; each billable call is priced before it ` +
      `runs.</p>\n<ul class="docs-cards">${cards.join('')}</ul>`
  );
}

/** What search reads of an entry beyond its title and summary. */
function searchSource(entry, conceptHeadings) {
  if (entry._render?.page) return { page: entry._render.page };
  if (entry.kind !== 'concept') return {};
  return {
    headings: conceptHeadings.get(entry.id),
    body: entry._render.body.replace(/[#`*_>|-]+/g, ' ').replace(/\s+/g, ' ')
  };
}

/** The manifest and search index, from the kit. Returns the manifest's problems. */
function indexFiles(site, conceptHeadings) {
  const { kit, config, entries, files, out } = site;
  const about = { site: config.site, origin: config.origin };
  const manifest = kit.manifestFiles({ ...about, generatedBy: `docs-kit ${kit.version}` }, entries);
  const records = entries.flatMap(entry => kit.entryRecords(entry, searchSource(entry, conceptHeadings)));
  const search = kit.searchIndexFiles(
    { ...about, siblings: config.siblings, synonyms: config.synonyms || {} },
    records
  );
  for (const [name, content] of [...manifest.files, ...search]) files.set(`${out}/${name}`, content);
  return manifest.problems;
}

/** The docs as one plain-text file for agents (DBA DX10); `index` moves the entry index out. */
async function agentFiles({ config, entries, files }) {
  if (!config.llmsDocs) return;
  const { llmsDocs, llmsDocsIndex } = await import('../../frontend/docs-kit/node/llms.mjs');
  const { path, name, intro, index } = config.llmsDocs;
  files.set(path, llmsDocs({ name, origin: config.origin, entries, intro, indexUrl: index?.url }));
  if (index) files.set(index.path, llmsDocsIndex({ name, origin: config.origin, entries }));
}

/**
 * Every typed link, page reference and id link in a Markdown body must resolve, here or in a copy
 * of another site's manifest (config.siblingManifestsDir).
 */
function linkProblems({ kit, config, entries, concepts, markdownPages, guidePages, resolve }) {
  const links = [
    ...entries.flatMap(entry =>
      Object.entries(entry.links || {})
        .filter(([type]) => type !== 'used_by')
        .flatMap(([type, ids]) => ids.map(id => [id, `${entry.id} links.${type}`]))
    ),
    ...[...concepts, ...markdownPages].flatMap(entry => bodyIds(entry._render.body).map(id => [id, `${entry.id} body`])),
    ...guidePages.flatMap(item => item.refs.map(id => [id, `${config.guidesDir}/${item.file}`]))
  ];
  return links.flatMap(([id, where]) => {
    if (!kit.parseId(id)) return [`${where}: malformed id ${id}`];
    return resolve(id) ? [] : [`${where}: link to ${id} does not resolve`];
  });
}

/** Read every source of entries this site has; each directory is optional. */
async function loadSources(kit, config) {
  const from = (dir, load, /** @type {any} */ none = []) => (dir ? load(join(config.root, dir)) : none);
  const guides = from(config.guidesDir, dir => loadGuides(kit, dir, config.site, config.guideUrl), {
    entries: [],
    pages: []
  });
  const examplesKit = config.examplesDir ? await import('../../frontend/docs-kit/node/examples.mjs') : null;
  return {
    concepts: from(config.conceptsDir, dir => loadConcepts(kit, dir, config.site)),
    guides: guides.entries,
    guidePages: guides.pages,
    markdownPages: from(config.pagesDir, dir => loadMarkdownPages(kit, dir, config.site)),
    examplesKit,
    examples: from(config.examplesDir, dir => examplesKit?.exampleEntries(dir, config)),
    siblings: kit.createResolver(from(config.siblingManifestsDir, loadSiblingManifests))
  };
}

/**
 * Build the site's docs in memory.
 * @param {object} config
 * @param {string} config.root repo root
 * @param {string} config.site site key (hashbin, cronly)
 * @param {string} config.origin
 * @param {string[]} config.siblings the other docs origins the search box loads
 * @param {string} [config.outDir] relative to root; frontend/docs unless set
 * @param {object} [config.synonyms]
 * @param {object[]} config.entries operation, error, price and tool entries (url set to their reference page here)
 * @param {(page: { title: string, description: string, body: string, path: string }) => string} config.layout
 * @param {string} [config.conceptsDir] relative to root
 * @param {string} [config.guidesDir] relative to root
 * @param {(file: string) => string} [config.guideUrl]
 * @param {string} [config.pagesDir] Markdown pages, relative to root (rendered to /docs/<name>.html)
 * @param {string} [config.siblingManifestsDir] copies of the other sites' manifests, relative to root;
 *   links to their ids resolve to absolute URLs, and unknown ids fail the build
 * @param {string} [config.examplesDir] runnable examples (docs/examples/<slug>/, the kit's node/examples.mjs),
 *   relative to root: manifest entries, /docs/examples/<slug>.html and .json, and an index page
 * @param {{ path: string, name: string, intro?: string, index?: { path: string, url: string } }} [config.llmsDocs]
 *   the docs as one plain-text file for agents (the kit's node/llms.mjs)
 * @returns {Promise<{ files: Map<string, string>, entries: object[], problems: string[] }>} files keyed by path relative to root
 */
export async function buildDocsSite(config) {
  const kit = loadKit();
  const out = config.outDir || 'frontend/docs';
  const files = new Map();
  const sources = await loadSources(kit, config);
  const { concepts, guides, markdownPages, examples, siblings } = sources;
  const entries = [...config.entries, ...concepts, ...guides, ...markdownPages, ...examples];
  kit.addReverseLinks(entries);
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const resolve = id => byId.get(id) || siblings.get(id);
  const urlOf = id => byId.get(id)?.url || siblings.url(id, config.origin);
  const { escapeHtml: esc, safeHref } = kit;
  const link = id =>
    `<a href="${esc(safeHref(urlOf(id) || '#'))}" data-ref="${esc(id)}">${esc(resolve(id)?.title || id)}</a>`;
  const page = (path, title, description, body) =>
    files.set(`${out}${path.slice('/docs'.length)}`, config.layout({ title, description, body, path }));
  const site = { ...sources, kit, config, out, files, entries, resolve, urlOf, link, page };

  // Reference pages come first: they decide the urls every later page links to.
  referencePages(site);
  const conceptHeadings = conceptPages(site);
  markdownSitePages(site);
  examplePages(site);
  const problems = indexFiles(site, conceptHeadings);
  await agentFiles(site);
  problems.push(...linkProblems(site));
  return { files, entries, problems };
}

/** Split a call's argument text at top-level commas, honouring quotes and brackets (from DBA's kit). */
function splitArgs(text) {
  const args = [];
  let depth = 0;
  let quote = null;
  let current = '';
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      current += char;
      if (char === '\\') {
        current += text[++i] ?? '';
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      current += char;
      continue;
    }
    if ('([{'.includes(char)) depth += 1;
    if (')]}'.includes(char)) {
      if (depth === 0) {
        args.push(current.trim());
        return args;
      }
      depth -= 1;
    }
    if (char === ',' && depth === 0) {
      args.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  return args;
}
const literal = arg => /^(['"])((?:\\.|(?!\1).)*)\1$/s.exec(arg || '')?.[2].replace(/\\(.)/g, '$1') ?? null;
const templateText = arg => (/^`([^`]*)`$/.exec(arg || '')?.[1] || '').replace(/\$\{[^}]*\}/g, '…') || null;

/**
 * Error codes in source files: `new ApiError(status, 'code', 'message')` and
 * `assert(condition, 'code', 'message'[, status])` calls with literal arguments, and a
 * `code: 'x'` in a JSON response whose status is on the same line (`{ status: 4xx }`, `}, 4xx)`).
 * @param {string[]} paths absolute file paths
 * @returns {Map<string, { code: string, status: number, message: string | null }>}
 */
export function collectErrorCodes(paths) {
  const codes = new Map();
  const add = (code, status, message) => {
    if (!code || !/^[a-z][a-z0-9_]{2,63}$/.test(code) || !(status >= 400 && status < 600) || codes.has(code)) return;
    codes.set(code, { code, status, message: message && message !== code ? message : null });
  };
  for (const path of paths) {
    const text = readFileSync(path, 'utf8');
    for (const match of text.matchAll(/new ApiError\(|\bassert\(/g)) {
      const args = splitArgs(text.slice(match.index + match[0].length));
      if (match[0].startsWith('new')) add(literal(args[1]), Number(args[0]), literal(args[2]) || templateText(args[2]));
      else add(literal(args[1]), args[3] ? Number(args[3]) : 400, literal(args[2]) || templateText(args[2]));
    }
    for (const line of text.split('\n')) {
      const code = /\bcode: '([a-z][a-z0-9_]{2,63})'/.exec(line)?.[1];
      const status = Number(/status: (\d{3})\b|\}, (\d{3})\)/.exec(line)?.slice(1).find(Boolean));
      add(
        code,
        status,
        [/\berror: '([^']{4,200})'/, /\bmessage: '([^']{4,200})'/, /new Error\('([^']{4,200})'\)/]
          .map(pattern => pattern.exec(line)?.[1])
          .find(item => item && item !== code)
      );
    }
  }
  return codes;
}
