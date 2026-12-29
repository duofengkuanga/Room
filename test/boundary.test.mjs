import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { registerDeliveryAdapter, registerDiscoveryAdapter } from '../lib/host-registry.mjs';
import { DatabaseSync } from '../lib/sqlite.mjs';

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

test('SQLite access stays centralized in lib/sqlite.mjs and read-only access uses openReadOnlyDatabase', () => {
  const files = ['bin', 'lib', 'integrations', 'scripts'].flatMap(collectSourceFiles).sort();
  for (const file of files) {
    if (file === 'lib/sqlite.mjs') continue;
    const text = stripComments(readFileSync(join(root, file), 'utf8'));
    assert.doesNotMatch(
      text,
      /['"](?:node:sqlite|bun:sqlite)['"]/,
      `${file} must import SQLite helpers from lib/sqlite.mjs instead of node:sqlite/bun:sqlite directly`
    );
    assert.doesNotMatch(
      text,
      /new\s+DatabaseSync\s*\([^)]*read[Oo]nly\s*:\s*true/,
      `${file} must call openReadOnlyDatabase() instead of passing readOnly/readonly to DatabaseSync`
    );
  }
  assert.throws(() => new DatabaseSync(':memory:', { readOnly: true }), /openReadOnlyDatabase/);
  assert.throws(() => new DatabaseSync(':memory:', { readonly: true }), /openReadOnlyDatabase/);
});

test('standalone bundler collects every local module imported by runtime code', () => {
  const bundledRoots = new Set(['bin', 'lib', 'skills', 'integrations']);
  const files = ['bin', 'lib', 'integrations'].flatMap(collectSourceFiles).sort();
  for (const file of files) {
    for (const { target } of extractImports(file)) {
      const top = target.split('/')[0];
      const allowed =
        target === 'package.json' ||
        (bundledRoots.has(top) &&
          (basename(target) === 'LICENSE.upstream' ||
            (target.startsWith('skills/') && /\.md$/i.test(target)) ||
            /\.(?:mjs|js|json|yaml|py)$/i.test(target)));
      assert.ok(allowed, `${file} imports ${target}, which scripts/build-standalone.mjs does not bundle`);
      assert.ok(existsSync(join(root, target)), `${file} imports missing target ${target}`);
    }
  }
});

test('headless agy --dangerously-skip-permissions stays isolated and gated in integrations/lark/hub.mjs', () => {
  const files = ['bin', 'lib', 'integrations'].flatMap(collectSourceFiles).sort();
  for (const file of files) {
    const text = stripComments(readFileSync(join(root, file), 'utf8'));
    if (file === 'integrations/lark/hub.mjs') {
      assert.match(text, /isAgyGateHookInstalled/, 'hub.mjs must check isAgyGateHookInstalled before bypassing agy prompts');
    } else {
      assert.doesNotMatch(
        text,
        /--dangerously-skip-permissions/,
        `${file} must not pass --dangerously-skip-permissions outside integrations/lark/hub.mjs`
      );
    }
  }
});

test('shipped skills/room/SKILL.md only references valid Room subcommands and repo doc/package pointers stay valid', () => {
  const skillText = readFileSync(join(root, 'skills', 'room', 'SKILL.md'), 'utf8');
  const helpText = readFileSync(join(root, 'lib', 'cli-help.mjs'), 'utf8');
  const registered = new Set(['help', 'version', 'sessions', 'unregister']);
  for (const match of helpText.matchAll(/\[\s*'([a-z][a-z0-9-]*)'\s*,/g)) registered.add(match[1]);

  for (const match of skillText.matchAll(/`room\s+([a-z][a-z0-9-]*)\b/g)) {
    assert.ok(registered.has(match[1]), `skills/room/SKILL.md references unknown subcommand: room ${match[1]}`);
  }
  assert.match(skillText, /excludes Claude Code/i, 'skills/room/SKILL.md must preserve the Claude Code exclusion notice');

  // Every entry declared in package.json "files" must exist (prevents agents chasing ghost files).
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  for (const entry of pkg.files ?? []) {
    assert.ok(existsSync(join(root, entry)), `package.json files entry does not exist: ${entry}`);
  }

  // Every relative markdown link across tracked markdown docs must resolve to an existing file.
  const collectMarkdown = (dir) => {
    const out = [];
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const rel = dir === '.' ? entry.name : join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collectMarkdown(rel));
      else if (entry.isFile() && /\.md$/i.test(entry.name)) out.push(rel);
    }
    return out;
  };
  for (const mdFile of collectMarkdown('.')) {
    const mdText = readFileSync(join(root, mdFile), 'utf8');
    const mdDir = dirname(join(root, mdFile));
    for (const match of mdText.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      const link = match[1].trim();
      if (!link || /^(?:https?:|mailto:|#)/i.test(link)) continue;
      assert.ok(existsSync(resolve(mdDir, link)), `${mdFile} has broken relative link: ${link}`);
    }
  }
});
