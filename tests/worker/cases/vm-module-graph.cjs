'use strict';
const assert = require('node:assert/strict');
const { createContext, SourceTextModule, SyntheticModule } = require('node:vm');

async function graph() {
  const changes = [];
  const context = createContext({ changes });
  const opts = { context, identifier:'fixture:shared' };
  const source = new SyntheticModule(['n'], function() {
    changes.push('leaf');
    this.setExport('n', 2);
  }, opts);
  assert.equal(source.status, 'linked');
  assert.equal(source.link(), undefined);
  source.setExport('n', 1);
  const a = new SourceTextModule([
    'import { b } from "b";',
    'import { n } from "leaf";',
    'export { n } from "leaf";',
    'export const read = () => b() + n;',
    'changes.push("a")',
  ].join('\n'), opts);
  const b = new SourceTextModule([
    'import { n } from "a";',
    'export function b() { return n * 10; }',
    'changes.push("b")',
  ].join('\n'), opts);
  const root = new SourceTextModule([
    'export * as first from "a";',
    'export * as second from "a";',
    'export { n as direct } from "leaf";',
    'await 0;',
    'changes.push("root")',
  ].join('\n'), opts);
  const names = new Map([[a, 'a'], [b, 'b'], [root, 'root']]);
  const calls = [];
  const pending = root.link(async (specifier, parent, extra) => {
    calls.push([names.get(parent), specifier]);
    assert.equal(extra.attributes, extra.assert);
    return { a, b, leaf:source }[specifier];
  });
  assert.equal(root.status, 'linking');
  await pending;
  assert.deepEqual(a.dependencySpecifiers, ['b', 'leaf']);
  assert.equal(root.context, context);
  assert.equal(root.hasTopLevelAwait(), true);
  assert.equal(root.hasAsyncGraph(), true);
  assert.equal(b.hasAsyncGraph(), false);
  assert.equal(root.namespace.direct, 1);
  const evaluation = root.evaluate();
  assert.equal(root.status, 'evaluated');
  await evaluation;
  assert.equal(root.namespace.first, root.namespace.second);
  assert.equal(root.namespace.first.read(), 22);
  source.setExport('n', 4);
  assert.equal(root.namespace.direct, 4);
  assert.equal(a.namespace.read(), 44);
  await root.evaluate();
  assert.deepEqual(changes, ['b', 'leaf', 'a', 'root']);
  assert.equal(globalThis.changes, undefined);
  console.log(JSON.stringify([calls, changes, root.namespace.direct, b.namespace.b()]));
}
graph().catch(error => { console.error(error); process.exitCode = 1; });
