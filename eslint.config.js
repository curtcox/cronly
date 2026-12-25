import js from '@eslint/js';
import globals from 'globals';

const BILLING_OP_LITERAL =
  'Literal[value=/^(hook|secret_rotation|dba_link|dba_decision|one_shot|dba_job_proof|dba_job|site_event|account_event)$/]';
const ANY_OP_LITERAL =
  'Literal[value=/^(run|hook|change|secret_rotation|read|dba_link|dba_decision|prose|one_shot|dba_job_proof|dba_job|site_event|account_event)$/]';

export default [
  { ignores: ['frontend/vendor/**'] },
  js.configs.recommended,
  {
    files: ['**/*.js', '**/*.mjs', '**/*.cjs'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: { ...globals.browser, ...globals.node } },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    rules: {
      'no-constant-condition': ['error', { checkLoops: false }],
      'no-unused-vars': [
        'error',
        { varsIgnorePattern: '^_', argsIgnorePattern: '^_', caughtErrors: 'none' }
      ],
      'max-len': ['error', { code: 300, ignoreUrls: true }],
      'no-restricted-syntax': [
        'error',
        {
          selector: `ArrayExpression:has(${BILLING_OP_LITERAL}):has(${ANY_OP_LITERAL} ~ ${ANY_OP_LITERAL})`,
          message: 'Declare operation sets in src/utils/operation-registry.js instead of inline op-name arrays.'
        }
      ]
    }
  },
  {
    files: ['src/vendor/**', 'frontend/docs-kit/**', 'frontend/sdk/**'],
    // Copied byte for byte from their own repositories, which lint them.
    rules: { 'max-len': 'off', 'no-restricted-syntax': 'off', 'no-useless-assignment': 'off', 'preserve-caught-error': 'off' }
  },
  {
    files: ['src/utils/operation-registry.js', 'src/rpc/operation-names.js', '**/*.test.js'],
    rules: { 'no-restricted-syntax': 'off' }
  }
];
