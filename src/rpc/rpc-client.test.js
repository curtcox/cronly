import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Linter } from 'eslint';
import { expect, it, vi } from 'vitest';
import { rpcOperationNames } from '../../scripts/generate-rpc-operations.mjs';
import { RPC_OPERATION_NAMES } from './operation-names.js';
import { doRpc } from './rpc-client.js';

it('generates the checked wire contract from the receiving objects’ operation maps', () => {
  expect(RPC_OPERATION_NAMES, 'Run npm run rpc:generate after changing a server operation map').toEqual(rpcOperationNames());
});

it('rejects undeclared bindings, operations from other objects, and inherited names before lookup', async () => {
  const idFromName = vi.fn();
  const get = vi.fn();
  const env = { ACCOUNTS: { idFromName, get } };
  await expect(doRpc(env, 'ACCOUNT', 'alice', 'config')).rejects.toMatchObject({ code: 'unknown_binding' });
  for (const op of ['confg', 'configure', '__proto__', 'constructor', 'toString', ['config']]) {
    await expect(doRpc(env, 'ACCOUNTS', 'alice', op)).rejects.toMatchObject({ code: 'unknown_operation' });
  }
  expect(idFromName).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
});

it('preserves the private JSON envelope and typed errors for declared calls', async () => {
  const fetch = vi.fn(async request => {
    expect(request.method).toBe('POST');
    expect(await request.json()).toEqual({ id: 'run', op: 'start' });
    return Response.json({ code: 'budget_day', error: 'Job day budget exceeded', needed_microdollars: 23 }, { status: 402 });
  });
  const get = vi.fn(() => ({ fetch }));
  const env = { JOBS: { idFromName: id => id, get } };
  await expect(doRpc(env, 'JOBS', 'alice:nightly', 'start', { id: 'run', op: 'configure' }))
    .rejects.toMatchObject({ status: 402, code: 'budget_day', details: { needed_microdollars: 23 } });
  expect(get).toHaveBeenCalledWith('alice:nightly');
  expect(fetch).toHaveBeenCalledTimes(1);
});

function operationNames(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return [node.value];
  if (node?.type === 'ConditionalExpression') {
    const yes = operationNames(node.consequent);
    const no = operationNames(node.alternate);
    if (yes && no) return [...yes, ...no];
  }
  return null;
}

it('checks every production RPC call against its server map, including unexecuted branches', () => {
  const linter = new Linter();
  linter.defineRule('declared-do-rpc', {
    create(context) {
      const clients = new Set();
      return {
        Program(node) {
          for (const entry of node.body) {
            if (entry.type !== 'ImportDeclaration' || !entry.source.value.endsWith('/rpc-client.js')) continue;
            for (const specifier of entry.specifiers) {
              if (specifier.type === 'ImportSpecifier' && specifier.imported.name === 'doRpc') clients.add(specifier.local.name);
              else context.report({ node: specifier, message: 'Use a named import of doRpc so its call can be checked.' });
            }
          }
        },
        CallExpression(node) {
          if (node.callee.type !== 'Identifier' || !clients.has(node.callee.name)) return;
          const binding = node.arguments[1];
          if (binding?.type !== 'Literal' || !Object.hasOwn(RPC_OPERATION_NAMES, binding.value)) {
            context.report({ node, message: 'Use a declared Durable Object binding name.' });
            return;
          }
          const names = operationNames(node.arguments[3]);
          if (!names) {
            context.report({ node, message: 'Name the RPC operation at the call site.' });
            return;
          }
          for (const name of names) {
            if (!RPC_OPERATION_NAMES[binding.value].includes(name)) context.report({ node, message: `${binding.value} does not declare ${name}.` });
          }
        }
      };
    }
  });

  const root = fileURLToPath(new URL('../', import.meta.url));
  const violations = [];
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.js') || entry.name.endsWith('.test.js')) continue;
    const path = join(entry.parentPath, entry.name);
    const file = relative(root, path);
    if (file.startsWith('vendor/') || file === 'rpc/rpc-client.js') continue;
    const config = {
      parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
      rules: {
        'declared-do-rpc': 'error',
        'no-restricted-imports': ['error', { patterns: [{ group: ['**/rpc.js'], message: 'Use the checked doRpc client.' }] }]
      }
    };
    for (const { line, message } of linter.verify(readFileSync(path, 'utf8'), config)) {
      violations.push(`${file}:${line} ${message}`);
    }
  }
  expect(violations).toEqual([]);
});
