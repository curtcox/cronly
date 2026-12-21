/**
 * Implementation-neutral runner for `spec/vectors/*.json` (format `cronly-http-v1`).
 *
 * It knows nothing about cronly's internal code: an adapter supplies `origin`, `headers(identity)`
 * (creating funded identities on first use, except identities ending in `-unfunded` which start at
 * 0 µ$), and an optional `fetch`. Any server passing all suites conforms to `spec/protocol.md`.
 */
import { readFileSync, readdirSync } from 'node:fs';

export const FORMAT = 'cronly-http-v1';
const VECTOR_DIR = new URL('./vectors/', import.meta.url);

/** Reads every suite in `spec/vectors/`, or the named files, and checks vector IDs are unique. */
export function readVectors(
  files = readdirSync(VECTOR_DIR)
    .filter(f => f.endsWith('.json'))
    .sort()
) {
  const vectors = files.flatMap(file => {
    const suite = JSON.parse(readFileSync(new URL(file, VECTOR_DIR), 'utf8'));
    if (suite.format !== FORMAT) throw new Error(`${file}: unsupported format ${suite.format}`);
    return suite.vectors.map(v => ({ ...v, suite: file }));
  });
  const ids = vectors.map(v => v.id);
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate vector ids');
  return vectors;
}

/** Replaces `{{name}}`; a whole-string variable preserves its original JSON type. */
export function substitute(value, vars) {
  const get = name => {
    if (!vars.has(name)) throw new Error(`Unknown variable ${name}`);
    return vars.get(name);
  };
  if (typeof value === 'string') {
    const whole = /^\{\{([\w-]+)\}\}$/.exec(value);
    return whole ? get(whole[1]) : value.replace(/\{\{([\w-]+)\}\}/g, (_, name) => String(get(name)));
  }
  if (Array.isArray(value)) return value.map(item => substitute(item, vars));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, vars)]));
  }
  return value;
}

function checkType(kind, actual) {
  const checks = {
    integer: Number.isSafeInteger(actual),
    string: typeof actual === 'string' && actual.length > 0,
    boolean: typeof actual === 'boolean',
    array: Array.isArray(actual),
    object: Boolean(actual) && typeof actual === 'object' && !Array.isArray(actual)
  };
  if (checks[kind] === undefined) throw new Error(`Unknown $type ${kind}`);
  return checks[kind];
}

function checkMatcher(expected, actual, path) {
  const bad = text => [`${path}: ${text}`];
  if ('$type' in expected) {
    return checkType(expected.$type, actual) ? [] : bad(`expected ${expected.$type}, got ${JSON.stringify(actual)}`);
  }
  if ('$absent' in expected) return actual === undefined ? [] : bad('must be absent');
  if ('$not' in expected) return actual !== expected.$not ? [] : bad(`must not be ${JSON.stringify(actual)}`);
  if ('$min' in expected) {
    return Number.isSafeInteger(actual) && actual >= expected.$min
      ? []
      : bad(`expected integer >= ${expected.$min}, got ${JSON.stringify(actual)}`);
  }
  if ('$max' in expected) {
    return Number.isSafeInteger(actual) && actual <= expected.$max
      ? []
      : bad(`expected integer <= ${expected.$max}, got ${JSON.stringify(actual)}`);
  }
  if ('$prefix' in expected) {
    return typeof actual === 'string' && actual.startsWith(expected.$prefix)
      ? []
      : bad(`expected string starting with ${JSON.stringify(expected.$prefix)}, got ${JSON.stringify(actual)}`);
  }
  if ('$contains' in expected) {
    return typeof actual === 'string' && actual.includes(expected.$contains)
      ? []
      : bad(`expected string containing ${JSON.stringify(expected.$contains)}, got ${JSON.stringify(actual)}`);
  }
  return null;
}

/** Compares a partial expectation; extra fields in the response are allowed. */
export function compare(expected, actual, path = 'response') {
  const bad = text => [`${path}: ${text}`];
  if (expected === null || typeof expected !== 'object') {
    return expected === actual ? [] : bad(`expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
  const matched = checkMatcher(expected, actual, path);
  if (matched) return matched;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return bad(`expected ${expected.length} items`);
    const out = [];
    for (const [i, item] of expected.entries()) out.push(...compare(item, actual[i], `${path}[${i}]`));
    return out;
  }
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) {
    return bad(`expected an object, got ${JSON.stringify(actual)}`);
  }
  const out = [];
  for (const [key, value] of Object.entries(expected)) out.push(...compare(value, actual[key], `${path}.${key}`));
  return out;
}

const at = (value, path) => path.split('.').reduce((v, key) => v?.[key], value);

/**
 * Runs one conformance vector and returns its failure messages (empty array when passing).
 * @param {Record<string, any>} vector
 * @param {{ origin: string, headers: (identity: string, options: { funded: boolean }) => Promise<Record<string, string>> | Record<string, string>, fetch?: typeof fetch }} adapter
 */
export async function runVector(vector, adapter) {
  const failures = [];
  const vars = new Map([['run', `c${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`]]);
  const doFetch = adapter.fetch ?? fetch;
  try {
    for (const [i, raw] of vector.steps.entries()) {
      const label = `${vector.id} step ${i + 1}`;
      const step = substitute(raw, vars);
      const authHeaders = step.as
        ? await adapter.headers(`${vars.get('run')}-${step.as}`, { funded: step.as !== 'unfunded' })
        : {};
      const body = step.json === undefined ? undefined : JSON.stringify(step.json);
      const headers = {
        ...authHeaders,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(step.headers ?? {})
      };
      const response = await doFetch(new URL(step.path, adapter.origin), {
        method: step.method ?? 'GET',
        headers,
        body
      });
      const text = await response.text();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
      const actual = {
        status: response.status,
        body: parsed,
        headers: Object.fromEntries(response.headers)
      };
      if (response.status >= 400 && (typeof parsed?.error !== 'string' || typeof parsed?.code !== 'string')) {
        failures.push(`${label}: errors must be JSON with error and code strings`);
      }
      if ('expect' in step) failures.push(...compare(step.expect, actual, label));
      for (const [name, path] of Object.entries(step.capture ?? {})) {
        const value = at(actual, path);
        if (value === undefined || value === null) throw new Error(`${label}: nothing to capture at ${path}`);
        vars.set(name, value);
      }
      if (failures.length) break;
    }
  } catch (error) {
    failures.push(`${vector.id}: ${error.message}`);
  }
  return failures;
}
