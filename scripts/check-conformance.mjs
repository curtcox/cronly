#!/usr/bin/env node
/**
 * Run cronly protocol conformance vectors (`spec/vectors/*.json`) against a live local or
 * self-hosted server (default `http://localhost:8787`, override with `CRONLY_ORIGIN`).
 */
import { readVectors, runVector } from '../spec/run-vectors.mjs';

const origin = (process.env.CRONLY_ORIGIN || 'http://localhost:8787').replace(/\/$/, '');
const fundedIdentities = new Set();

const adapter = {
  origin,
  async headers(identity, { funded }) {
    const auth = { Authorization: `LocalDev ${identity}` };
    if (funded && !fundedIdentities.has(identity)) {
      fundedIdentities.add(identity);
      const res = await fetch(`${origin}/api/dev/deposit`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount_microdollars: 1000000 })
      });
      if (!res.ok) throw new Error(`Could not fund ${identity}: HTTP ${res.status}`);
    }
    return auth;
  }
};

const vectors = readVectors();
let failed = 0;
for (const vector of vectors) {
  const failures = await runVector(vector, adapter);
  if (failures.length) {
    failed++;
    console.error(`✗ ${vector.suite} / ${vector.id}`);
    for (const line of failures) console.error(`  ${line}`);
  } else {
    console.log(`✓ ${vector.suite} / ${vector.id}`);
  }
}

if (failed) {
  console.error(`\n${failed} of ${vectors.length} conformance vectors failed against ${origin}.`);
  process.exit(1);
}
console.log(`\n✓ All ${vectors.length} conformance vectors passed against ${origin}.`);
