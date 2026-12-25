import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const LIMITS = {
  'cpu-limit': /CPU|exceeded.*(?:time|resource).*limit/i,
  'subrequest-limit': /subrequest|too many.*requests/i
};

function nativeDiagnostic({ runtime_error: error, result }) {
  if (error?.message) return error.message;
  return (result?.status === 'success' && JSON.parse(result.return_value)?.native_error) || '';
}

function verifyIsolation(value, result, index) {
  const [marker, other] = index === 0 ? ['left', 'right'] : ['right', 'left'];
  assert.equal(value, marker);
  assert(result.console.includes(marker));
  assert(!result.console.includes(other));
  assert(result.console.includes('«secret:token»'));
  assert(!JSON.stringify(result).includes('probe-private-marker'));
}

/** Runs must report their own CPU time once, and that time must follow the work done, not the time taken. */
function verifyCpuTime(runs) {
  // Cloudflare loses a report now and then. Those runs are charged an estimate, which must stay rare.
  const lost = runs.filter(run => run.cpu_estimated).length;
  assert(lost <= runs.length / 20, `${lost} of ${runs.length} runs had no CPU time report`);
  for (const { name, cpu_ms, cpu_estimated, traces } of runs) {
    if (cpu_estimated) continue;
    if (name === 'broken') {
      assert.deepEqual([traces.length, cpu_ms], [0, 0], 'Code that does not parse was not recognized');
      continue;
    }
    assert.equal(traces.length, 1, `${name}: expected one trace`);
    assert(Number.isFinite(cpu_ms), `${name}: the executor got no CPU time`);
    assert.equal(cpu_ms, Math.ceil(traces[0].cpu_ms), `${name}: the executor got another CPU time`);
  }
  const cpu = name => runs.find(run => run.name === name).cpu_ms;
  assert.equal(JSON.parse(runs.find(run => run.name === 'self-call').return_value), 'none', 'Customer code can call its own Worker');
  assert(cpu('waiting') < 50, 'Waiting was counted as CPU time');
  assert(cpu('busy-60') > cpu('busy-20') && cpu('busy-20') > cpu('idle-again'), 'CPU time does not follow the work done');
  for (const limit of [50, 200]) assert(cpu(`limit-${limit}`) >= limit / 2, 'A stopped run did not report its CPU time');
}

/** Reject generic action failures: only explicit native-limit diagnostics pass. */
export function verifyProbe(name, data) {
  assert.equal(data.case, name);
  if (Object.hasOwn(LIMITS, name)) {
    assert.match(nativeDiagnostic(data), LIMITS[name], `${name}: native limit rejection missing`);
    return;
  }
  if (name === 'cpu-time') return verifyCpuTime(data.result);
  const results = name === 'isolation' ? data.result : [data.result];
  assert.equal(results?.length, name === 'isolation' ? 2 : 1);
  for (const [index, result] of results.entries()) {
    assert.equal(result.status, 'success', `${name}: control did not succeed`);
    const value = JSON.parse(result.return_value);
    if (name === 'smoke') assert.equal(value, 'sandbox-ready');
    if (name === 'cpu-control') assert(Number.isFinite(value) && value > 0);
    if (name.startsWith('native-')) assert.equal(value, true, `${name}: native networking escaped`);
    if (name === 'subrequest-control') assert.equal(value, 200);
    if (name === 'isolation') verifyIsolation(value, result, index);
  }
}

/** Retry only refusals from before execution, while the address and the secrets propagate. */
export async function requestProbe(origin, name, token) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${origin}/${name}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(90000)
    });
    if (![401, 404].includes(response.status) || attempt === 7) return response;
    await response.body?.cancel();
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
}

/** A new workers.dev address answers 404 until it is live; the Worker itself answers 401 without a token. */
export async function unauthenticatedStatus(origin) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${origin}/smoke`, { method: 'POST', signal: AbortSignal.timeout(15000) });
    await response.body?.cancel();
    if (response.status !== 404 || attempt === 14) return response.status;
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
}

async function wrangler(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('npx', ['--no-install', 'wrangler', ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, WRANGLER_LOG_PATH: process.env.WRANGLER_LOG_PATH || resolvePath('wrangler.log') }
    });
    let output = '';
    child.stdout.on('data', data => {
      output += data;
    });
    child.stderr.on('data', data => {
      output += data;
    });
    child.on('error', reject);
    child.on('exit', code =>
      code === 0 ? resolve(output) : reject(new Error(`Wrangler ${args[0]} failed:\n${output}`))
    );
    child.stdin.end(input);
  });
}
let directory;
const resolvePath = name => resolve(directory, name);

/** Deploy and remove an isolated runtime probe using the existing Wrangler login. */
export async function probeSandbox() {
  assert.equal(
    process.env.CRONLY_LIVE_ACCEPTANCE,
    '1',
    'Set CRONLY_LIVE_ACCEPTANCE=1 to authorize a temporary Cloudflare runtime probe (estimated maximum $0.10).'
  );
  const name = `cronly-sandbox-probe-${crypto.randomUUID().slice(0, 8)}`;
  directory = await mkdtemp(resolve(tmpdir(), 'cronly-sandbox-probe-'));
  const config = resolvePath('wrangler.toml');
  const main = fileURLToPath(new URL('./sandbox-probe-worker.js', import.meta.url));
  const expires = Date.now() + 10 * 60000;
  await writeFile(
    config,
    `name = ${JSON.stringify(name)}\nmain = ${JSON.stringify(main)}` +
      `\ncompatibility_date = "2026-10-30"\ncompatibility_flags = ["nodejs_compat"]\nworkers_dev = true\n` +
      `preview_urls = false\n[vars]\nPROBE_EXPIRES_AT = "${expires}` +
      `"\n[limits]\ncpu_ms = 1000\n[[worker_loaders]]\nbinding = "LOADER"\n[[ratelimits]]\nname = "PROBE_LIMITER"\n` +
      `namespace_id = "${parseInt(crypto.randomUUID().slice(0, 8), 16)}` +
      `"\nsimple = { limit = 12, period = 60 }\n[observability]\nenabled = false\n` +
      `[[durable_objects.bindings]]\nname = "ACCOUNTS"\nclass_name = "ProbeAccount"\n` +
      `[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["ProbeAccount"]\n`
  );
  const token = crypto.randomUUID() + crypto.randomUUID();
  const sources = [
    'scripts/sandbox-probe-worker.js',
    'scripts/sandbox-probe-cpu.js',
    'src/executor/javascript.js',
    'src/executor/cpu-time.js',
    'src/durable-objects/cpu-times.js',
    'src/services/javascript-package.js',
    'src/services/redaction.js'
  ];
  const source_sha256 = Object.fromEntries(
    await Promise.all(
      sources.map(async path => [
        path,
        createHash('sha256')
          .update(await readFile(new URL(`../${path}`, import.meta.url)))
          .digest('hex')
      ])
    )
  );
  /** @type {{ cases: any[], errors: Array<{ case: string, message: string }>, [field: string]: any }} */
  const report = {
    worker: name,
    checked_at: new Date().toISOString(),
    source_sha256,
    cases: [],
    errors: [],
    cleaned_up: false
  };
  let deployed = false;
  try {
    // Delete the unique name even if deploy creates the Worker and then loses its reply.
    deployed = true;
    const deployment = await wrangler(['deploy', '--config', config]);
    const origin = deployment.match(new RegExp(`https://${name}\\.[a-z0-9-]+\\.workers\\.dev`))?.[0];
    assert(origin, 'Wrangler did not return a workers.dev endpoint');
    await wrangler(
      ['secret', 'bulk', '--config', config],
      JSON.stringify({ PROBE_TOKEN: token, TOKEN_SIGNING_KEY: crypto.randomUUID() + crypto.randomUUID() })
    );
    assert.equal(await unauthenticatedStatus(origin), 401);
    for (const name of [
      'smoke',
      'cpu-control',
      'cpu-limit',
      'native-fetch',
      'native-connect',
      'subrequest-control',
      'subrequest-limit',
      'isolation',
      'cpu-time'
    ]) {
      try {
        const response = await requestProbe(origin, name, token);
        assert.equal(response.status, 200, `${name}: unexpected response status`);
        const data = await response.json();
        report.cases.push(data);
        verifyProbe(name, data);
        console.log(`Passed: ${name}`);
      } catch (error) {
        report.errors.push({ case: name, message: error.message });
        console.log(`Failed: ${name}`);
      }
    }
    assert.equal(report.errors.length, 0, report.errors.map(error => error.message).join('\n'));
  } finally {
    try {
      if (deployed) {
        await wrangler(['delete', '--config', config, '--force']);
        report.cleaned_up = true;
        console.log(`Removed temporary Worker ${name}`);
      }
    } finally {
      await writeFile(resolvePath('report.json'), JSON.stringify(report, null, 2) + '\n');
      console.log(`Probe evidence: ${resolvePath('report.json')}`);
    }
  }
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await probeSandbox();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
