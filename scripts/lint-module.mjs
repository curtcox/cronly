import { Linter } from 'eslint';

/**
 * Run ESLint rules over one ES module's source: this repository's structural checks (import layers,
 * RPC names, money writes) are rules over the syntax tree. A module that does not parse is reported
 * like any other finding.
 * @param {string} source
 * @param {{ rules: Record<string, any>, define?: Record<string, any> }} options `define` holds the
 *   repository's own rules by name; `rules` configures them as `local/<name>`, or ESLint's by name
 * @returns {{ line: number, message: string }[]}
 */
export function lintModule(source, { rules, define = {} }) {
  return new Linter().verify(source, {
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    plugins: { local: { rules: define } },
    rules
  });
}
