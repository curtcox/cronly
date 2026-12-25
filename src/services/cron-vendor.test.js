import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

// The workspace previews a schedule in the browser; the Worker fires it. Both must run the same engine.
it.each([
  ['croner', 'dist/croner.js'],
  ['cronstrue', 'dist/cronstrue.min.js']
])('serves the browser the installed %s', (name, file) => {
  expect(read(`frontend/vendor/${name}.js`)).toBe(read(`node_modules/${name}/${file}`));
});
