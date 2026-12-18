import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { registerDeliveryAdapter, registerDiscoveryAdapter } from '../lib/host-registry.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function collectSourceFiles(dir) {
  const results = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const rel = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectSourceFiles(rel));
    else if (entry.isFile() && /\.(?:mjs|js)$/i.test(entry.name)) results.push(rel);
  }
  return results;
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

function extractImports(relFile) {
  const text = stripComments(readFileSync(join(root, relFile), 'utf8'));
  const specs = [];
  for (const match of text.matchAll(/(?:import|export)\s+[^'"]*?\bfrom\s+['"]([^'"]+)['"]/g)) {
    specs.push({ spec: match[1], dynamic: false });
  }
  for (const match of text.matchAll(/\bimport\s+['"]([^'"]+)['"]/g)) {
    specs.push({ spec: match[1], dynamic: false });
  }
  for (const match of text.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    specs.push({ spec: match[1], dynamic: true });
  }
  return specs
    .filter(({ spec }) => spec.startsWith('.'))
    .map(({ spec, dynamic }) => ({
      target: relative(root, resolve(dirname(join(root, relFile)), spec)),
      dynamic
    }));
}

test('core bus boundary isolates integrations to host-registry and forbids cross-integration imports or cycles', () => {
  const files = ['bin', 'lib', 'integrations'].flatMap(collectSourceFiles).sort();
  const staticGraph = new Map();

  for (const file of files) {
    const imports = extractImports(file);
    staticGraph.set(file, imports.filter(i => !i.dynamic).map(i => i.target));

    if (file.startsWith('lib/') && file !== 'lib/host-registry.mjs') {
      const violations = imports.filter(i => i.target.startsWith('integrations/'));
      assert.deepEqual(violations, [], `${file} must not import integrations/* directly`);
    }

    if (file.startsWith('integrations/hosts/')) {
      const violations = imports.filter(i => i.target.startsWith('integrations/lan/') || i.target.startsWith('integrations/lark/'));
      assert.deepEqual(violations, [], `${file} must not import integrations/lan/* or integrations/lark/*`);
    }

    if (file.startsWith('integrations/lan/')) {
      const violations = imports.filter(i => i.target.startsWith('integrations/hosts/') || i.target.startsWith('integrations/lark/'));
      assert.deepEqual(violations, [], `${file} must not import integrations/hosts/* or integrations/lark/*`);
    }

    if (file.startsWith('integrations/lark/')) {
      const violations = imports.filter(i => i.target.startsWith('integrations/hosts/') || i.target.startsWith('integrations/lan/'));
      assert.deepEqual(violations, [], `${file} must not import integrations/hosts/* or integrations/lan/*`);
    }

    if (file === 'integrations/lark/party.mjs') {
      const violations = imports.filter(i => ['integrations/lark/lark-cli.mjs', 'integrations/lark/index.mjs'].includes(i.target));
      assert.deepEqual(violations, [], `${file} must not depend on CLI entrypoints`);
    }
  }

  // Verify the static module graph is acyclic.
  const state = new Map(); // 0 = unvisited, 1 = visiting, 2 = visited
  const cycles = [];
  function dfs(node, stack) {
    state.set(node, 1);
    for (const next of staticGraph.get(node) ?? []) {
      const s = state.get(next) ?? 0;
      if (s === 1) {
        cycles.push([...stack.slice(stack.indexOf(next)), next]);
      } else if (s === 0 && staticGraph.has(next)) {
        dfs(next, [...stack, next]);
      }
    }
    state.set(node, 2);
  }
  for (const file of files) {
    if ((state.get(file) ?? 0) === 0) dfs(file, [file]);
  }
  assert.deepEqual(cycles, [], 'Static module dependency graph must remain acyclic');
});

test('host-registry rejects excluded Claude Code adapter registrations', () => {
  assert.throws(() => registerDeliveryAdapter('claude-code', { match: () => true, deliver: async () => null }), /excludes Claude Code/);
  assert.throws(() => registerDiscoveryAdapter('claude', { discover: async () => [] }), /excludes Claude Code/);
});
