#!/usr/bin/env node
/**
 * Enforces the production import layers declared in AGENTS.md and checks for import cycles.
 *
 *   node scripts/check-layers.mjs          check every production module in src/
 *   node scripts/check-layers.mjs --json   emit machine-readable layer metrics
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Linter } from 'eslint';

/** Allowed target layers for each production layer (mirrors AGENTS.md "Import layers"). */
export const LAYER_RULES = {
  entry: new Set(['entry', 'api', 'auth', 'executor', 'durable-objects', 'services', 'rpc', 'utils', 'vendor']),
  api: new Set(['api', 'auth', 'executor', 'services', 'rpc', 'utils', 'vendor']),
  auth: new Set(['auth', 'services', 'rpc', 'utils', 'vendor']),
  executor: new Set(['executor', 'services', 'rpc', 'utils', 'vendor']),
  'durable-objects': new Set(['durable-objects', 'services', 'rpc', 'utils', 'vendor']),
  services: new Set(['services', 'rpc', 'utils', 'vendor']),
  rpc: new Set(['rpc', 'utils']),
  utils: new Set(['utils', 'vendor']),
  vendor: new Set(['vendor'])
};

/** Declared cross-root exceptions documented in AGENTS.md. */
export const EXTERNAL_EXCEPTIONS = new Map([
  ['src/services/docs-mcp.js', new Set(['frontend/docs-kit/docs-mcp.js'])]
]);

const ENTRY_FILES = new Set(['index.js', 'platform.js']);

/**
 * Determine the declared layer of a `src/`-relative POSIX path, or null if undeclared.
 * @param {string} srcRelPath
 * @returns {string | null}
 */
export function layerOf(srcRelPath) {
  const parts = srcRelPath.split('/');
  if (parts.length === 1) return ENTRY_FILES.has(parts[0]) ? 'entry' : null;
  const top = parts[0];
  return Object.hasOwn(LAYER_RULES, top) ? top : null;
}

/**
 * Parse a JS module with ESLint's parser and return all static/dynamic import specifiers.
 * @param {string} source
 * @returns {{ specifiers: Array<{ value: string, line: number }>, dynamicErrors: Array<{ line: number, message: string }> }}
 */
export function extractImports(source) {
  const specifiers = [];
  const dynamicErrors = [];
  const linter = new Linter();
  linter.defineRule('collect-imports', {
    create() {
      const record = node => {
        if (node.source?.type === 'Literal' && typeof node.source.value === 'string') {
          specifiers.push({ value: node.source.value, line: node.loc.start.line });
        }
      };
      return {
        ImportDeclaration: record,
        ExportNamedDeclaration: record,
        ExportAllDeclaration: record,
        ImportExpression(node) {
          if (node.source?.type === 'Literal' && typeof node.source.value === 'string') {
            specifiers.push({ value: node.source.value, line: node.loc.start.line });
          } else {
            dynamicErrors.push({
              line: node.loc.start.line,
              message: 'Use a literal module specifier in dynamic import() so layer boundaries can be checked.'
            });
          }
        }
      };
    }
  });
  linter.verify(source, {
    parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    rules: { 'collect-imports': 'error' }
  });
  return { specifiers, dynamicErrors };
}

/** Find directed cycles in a module adjacency map using deterministic DFS. */
export function findCycles(graph) {
  const state = new Map(); // 0/undefined = unvisited, 1 = visiting, 2 = visited
  const stack = [];
  const seen = new Set();
  const cycles = [];

  function visit(node) {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) || []) {
      const status = state.get(next);
      if (status === 1) {
        const start = stack.indexOf(next);
        const cycle = stack.slice(start);
        const minIndex = cycle.reduce((best, item, idx) => (item < cycle[best] ? idx : best), 0);
        const canonical = [...cycle.slice(minIndex), ...cycle.slice(0, minIndex), cycle[minIndex]];
        const key = canonical.join(' -> ');
        if (!seen.has(key)) {
          seen.add(key);
          cycles.push(canonical);
        }
      } else if (!status && graph.has(next)) {
        visit(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  }

  for (const node of [...graph.keys()].sort()) {
    if (!state.get(node)) visit(node);
  }
  return cycles;
}

/**
 * Scan all production `.js` files under `src/` and check layer rules and cycles.
 * @param {string} [root]
 */
export function checkLayers(root = process.cwd()) {
  const srcRoot = resolve(root, 'src');
  const violations = [];
  const graph = new Map();
  let files = 0;
  let imports = 0;

  const entries = readdirSync(srcRoot, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile() && e.name.endsWith('.js') && !e.name.endsWith('.test.js'))
    .map(e => join(e.parentPath, e.name))
    .sort();

  for (const fullPath of entries) {
    files += 1;
    const repoRel = relative(root, fullPath).replaceAll('\\', '/');
    const srcRel = relative(srcRoot, fullPath).replaceAll('\\', '/');
    const fromLayer = layerOf(srcRel);
    const edges = [];
    graph.set(repoRel, edges);

    if (!fromLayer) {
      violations.push(`${repoRel}:1 File is outside the declared layers in AGENTS.md.`);
      continue;
    }

    const { specifiers, dynamicErrors } = extractImports(readFileSync(fullPath, 'utf8'));
    for (const err of dynamicErrors) {
      violations.push(`${repoRel}:${err.line} ${err.message}`);
    }

    for (const { value, line } of specifiers) {
      imports += 1;
      if (!value.startsWith('.')) continue; // External package or runtime builtin (node:*, cloudflare:*)
      const resolvedTarget = resolve(dirname(fullPath), value);
      const targetRepoRel = relative(root, resolvedTarget).replaceAll('\\', '/');

      if (!existsSync(resolvedTarget)) {
        violations.push(`${repoRel}:${line} Unresolved relative import '${value}'.`);
        continue;
      }

      if (!targetRepoRel.startsWith('src/')) {
        const allowedExternal = EXTERNAL_EXCEPTIONS.get(repoRel);
        if (!allowedExternal?.has(targetRepoRel)) {
          violations.push(`${repoRel}:${line} Production module imports outside src/: '${targetRepoRel}'.`);
        }
        continue;
      }

      edges.push(targetRepoRel);
      const targetSrcRel = relative(srcRoot, resolvedTarget).replaceAll('\\', '/');
      const toLayer = layerOf(targetSrcRel);
      if (!toLayer || !LAYER_RULES[fromLayer].has(toLayer)) {
        violations.push(
          `${repoRel}:${line} Layer '${fromLayer}' may not import '${toLayer || 'unknown'}' (${targetRepoRel}).`
        );
      }
    }
  }

  const cycles = findCycles(graph);
  for (const cycle of cycles) {
    violations.push(`Import cycle detected: ${cycle.join(' -> ')}`);
  }

  return { ok: violations.length === 0, files, imports, cycles, violations };
}

function main(argv) {
  const asJson = argv.includes('--json');
  const result = checkLayers();
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  if (!result.ok) {
    console.error('Import layer check failed:\n' + result.violations.map(v => `  ${v}`).join('\n'));
    return 1;
  }
  console.log(`✓ ${result.files} production modules (${result.imports} imports) conform to declared layers with 0 cycles.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
