// Pin the published service-side meter; refresh only with tally's client:sync release.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { expect, it } from 'vitest';

const source = new URL('./vendor/tally/', import.meta.url);
const hashes = {
  "index.d.ts": "c286dd33679d638371ae7d9d1bc70cc2f14ab9c42d6e2253b9ec1ee13faa86fd",
  "index.js": "e31a27bb137b1d1a17b014b15ad0339b61d5ba09d23790942eca2ba17f544f6a",
  "local.js": "de98fcfef9340ad80f7dc6b8220cc2c11ec161adc8c4b833ae65f771f5a19512",
  "memory-storage.js": "027dd8d6598ff42a73b0328d0595e1c660155d627ade9ae1a7ee86ccabb2a89a",
  "meter.js": "0fe75ca83dc464a41e765ebac8395676513009c4e05d6aeafb6cc9307b64111a"
};

it('pins the exact client-v0.1.2 files and release reference', () => {
  expect(readdirSync(source).sort()).toEqual(['README.md', ...Object.keys(hashes)].sort());
  for (const [name, hash] of Object.entries(hashes)) {
    expect(createHash('sha256').update(readFileSync(new URL(name, source))).digest('hex')).toBe(hash);
  }
  expect(readFileSync(new URL('README.md', source), 'utf8')).toContain('client-v0.1.2');
});
