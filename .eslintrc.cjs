const BILLING_OP_LITERAL =
  'Literal[value=/^(hook|secret_rotation|dba_link|dba_decision|one_shot|dba_job_proof|dba_job|site_event|account_event)$/]';
const ANY_OP_LITERAL =
  'Literal[value=/^(run|hook|change|secret_rotation|read|dba_link|dba_decision|prose|one_shot|dba_job_proof|dba_job|site_event|account_event)$/]';

module.exports = {
  root: true,
  env: { es2022: true, browser: true, node: true },
  parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
  extends: ['eslint:recommended'],
  globals: { crypto: 'readonly', structuredClone: 'readonly' },
  rules: {
    'no-constant-condition': ['error', { checkLoops: false }],
    'no-unused-vars': [
      'error',
      { varsIgnorePattern: '^_', argsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }
    ],
    'max-len': ['error', { code: 300, ignoreUrls: true }],
    'no-restricted-syntax': [
      'error',
      {
        selector: `ArrayExpression:has(${BILLING_OP_LITERAL}):has(${ANY_OP_LITERAL} ~ ${ANY_OP_LITERAL})`,
        message: 'Declare operation sets in src/utils/operation-registry.js instead of inline op-name arrays.'
      }
    ]
  },
  overrides: [
    {
      files: ['src/vendor/**', 'frontend/docs-kit/**', 'frontend/sdk/**'],
      rules: { 'max-len': 'off', 'no-restricted-syntax': 'off' }
    },
    {
      files: ['src/utils/operation-registry.js', 'src/rpc/operation-names.js', '**/*.test.js'],
      rules: { 'no-restricted-syntax': 'off' }
    }
  ]
};
