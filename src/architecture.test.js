import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Linter } from 'eslint';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = fileURLToPath(new URL('./', import.meta.url));
const POLICY_HOMES = {
  PRICES: 'utils/pricing.js',
  COST_POLICY: 'utils/cost-policy.js',
  LLM_POLICY: 'utils/llm-policy.js',
  OPERATIONS: 'utils/operation-registry.js'
};
const DERIVED_MONEY_OWNERS = new Set(['durable-objects/definitions.js', 'services/definitions.js']);
const RESERVE_ALLOWED = new Set(['durable-objects/ledger.js', 'durable-objects/metered.js', 'durable-objects/account-operations.js']);
const BILLING_OP_PATTERN = /^(hook|secret_rotation|dba_link|dba_decision|one_shot|dba_job_proof|dba_job|site_event|account_event)$/;
const ANY_OP_PATTERN = /^(run|hook|change|secret_rotation|read|dba_link|dba_decision|prose|one_shot|dba_job_proof|dba_job|site_event|account_event)$/;

function productionFiles() {
  const files = [];
  for (const entry of readdirSync(SRC_ROOT, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.js') || entry.name.endsWith('.test.js')) continue;
    const full = join(entry.parentPath, entry.name);
    const rel = relative(SRC_ROOT, full).replaceAll('\\', '/');
    if (rel.startsWith('vendor/')) continue;
    files.push({ rel, full });
  }
  return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

function lintSnippet(source, rel, defineRules, rules) {
  const linter = new Linter();
  for (const [name, rule] of Object.entries(defineRules)) linter.defineRule(name, rule);
  return linter
    .verify(source, {
      parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
      rules
    })
    .map(({ line, message }) => `${rel}:${line} ${message}`);
}

const noDerivedMoneyWritesRule = {
  create(context) {
    const isDerivedKey = node =>
      (node?.type === 'Identifier' && node.name === 'max_run_microdollars') ||
      (node?.type === 'Literal' && node.value === 'max_run_microdollars');
    return {
      Property(node) {
        if (isDerivedKey(node.key)) {
          context.report({ node, message: 'Derived field max_run_microdollars may only be derived on read or stripped on write.' });
        }
      },
      MemberExpression(node) {
        if (isDerivedKey(node.property)) {
          context.report({ node, message: 'Derived field max_run_microdollars may only be derived on read or stripped on write.' });
        }
      }
    };
  }
};

const noStoragePutDerivedMoneyRule = {
  create(context) {
    const hasDerivedProp = node => {
      if (!node || typeof node !== 'object') return false;
      if (node.type === 'Property' && node.key?.type === 'Identifier' && node.key.name === 'max_run_microdollars') return true;
      for (const [key, value] of Object.entries(node)) {
        if (key === 'parent' || !value) continue;
        if (Array.isArray(value) ? value.some(hasDerivedProp) : hasDerivedProp(value)) return true;
      }
      return false;
    };
    return {
      CallExpression(node) {
        if (
          node.callee?.type === 'MemberExpression' &&
          node.callee.property?.type === 'Identifier' &&
          node.callee.property.name === 'put' &&
          node.arguments.some(hasDerivedProp)
        ) {
          context.report({ node, message: 'Never persist derived field max_run_microdollars to storage.' });
        }
      }
    };
  }
};

const singlePolicyHomeRule = rel => ({
  create(context) {
    return {
      VariableDeclarator(node) {
        if (node.id?.type !== 'Identifier') return;
        const owner = POLICY_HOMES[node.id.name];
        if (owner && rel !== owner) {
          context.report({ node, message: `${node.id.name} must live only in src/${owner}.` });
        }
      }
    };
  }
});

const noOpBranchingOutsideRegistryRule = {
  create(context) {
    return {
      SwitchStatement(node) {
        const opCases = node.cases.filter(c => c.test?.type === 'Literal' && typeof c.test.value === 'string' && ANY_OP_PATTERN.test(c.test.value));
        const hasBillingOp = opCases.some(c => BILLING_OP_PATTERN.test(c.test.value));
        if (opCases.length >= 2 && hasBillingOp) {
          context.report({ node, message: 'Put per-operation branching in src/utils/operation-registry.js instead of switching on op names.' });
        }
      }
    };
  }
};

describe('repository architecture invariants', () => {
  it('keeps derived max_run_microdollars out of storage and restricted to read projection / strip helpers', () => {
    const violations = [];
    for (const { rel, full } of productionFiles()) {
      const source = readFileSync(full, 'utf8');
      violations.push(
        ...lintSnippet(source, rel, { 'no-put-derived': noStoragePutDerivedMoneyRule }, { 'no-put-derived': 'error' })
      );
      if (!DERIVED_MONEY_OWNERS.has(rel)) {
        violations.push(
          ...lintSnippet(source, rel, { 'no-derived-money': noDerivedMoneyWritesRule }, { 'no-derived-money': 'error' })
        );
      }
    }
    expect(violations).toEqual([]);
  });

  it('keeps policy tables and operation branching in their single declared homes', () => {
    const violations = [];
    for (const { rel, full } of productionFiles()) {
      const source = readFileSync(full, 'utf8');
      violations.push(
        ...lintSnippet(source, rel, { 'single-policy-home': singlePolicyHomeRule(rel) }, { 'single-policy-home': 'error' })
      );
      if (rel !== 'utils/operation-registry.js') {
        violations.push(
          ...lintSnippet(source, rel, { 'no-op-switch': noOpBranchingOutsideRegistryRule }, { 'no-op-switch': 'error' })
        );
      }
    }
    expect(violations).toEqual([]);
  });

  it('restricts raw ledger reserve() imports to the metered helper, ledger, and explicit reserve RPC', () => {
    const violations = [];
    for (const { rel, full } of productionFiles()) {
      if (RESERVE_ALLOWED.has(rel)) continue;
      const source = readFileSync(full, 'utf8');
      violations.push(
        ...lintSnippet(source, rel, {}, {
          'no-restricted-imports': ['error', { patterns: [{ group: ['**/ledger.js'], importNames: ['reserve'] }] }]
        })
      );
    }
    expect(violations).toEqual([]);
  });

  it('keeps src/index.js free of any route-handler dispatch switch', () => {
    const source = readFileSync(join(SRC_ROOT, 'index.js'), 'utf8');
    const violations = lintSnippet(source, 'index.js', {}, {
      'no-restricted-syntax': [
        'error',
        { selector: 'SwitchStatement', message: 'Dispatch routes directly through API_ROUTES callables instead of a switch.' }
      ]
    });
    expect(violations).toEqual([]);
  });

  it('catches violations on synthetic negative examples', () => {
    expect(
      lintSnippet("await tx.put('def:jobs:a', { max_run_microdollars: 84 });", 'durable-objects/definitions.js', {
        'no-put-derived': noStoragePutDerivedMoneyRule
      }, { 'no-put-derived': 'error' })
    ).toHaveLength(1);

    expect(
      lintSnippet('const x = job.max_run_microdollars;', 'api/jobs.js', {
        'no-derived-money': noDerivedMoneyWritesRule
      }, { 'no-derived-money': 'error' })
    ).toHaveLength(1);

    expect(
      lintSnippet('const PRICES = { run: 99 };', 'api/quote.js', {
        'single-policy-home': singlePolicyHomeRule('api/quote.js')
      }, { 'single-policy-home': 'error' })
    ).toHaveLength(1);

    expect(
      lintSnippet("switch (op) { case 'run': return 1; case 'hook': return 2; }", 'api/quote.js', {
        'no-op-switch': noOpBranchingOutsideRegistryRule
      }, { 'no-op-switch': 'error' })
    ).toHaveLength(1);
  });
});
