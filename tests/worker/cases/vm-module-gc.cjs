'use strict';
const assert = require('node:assert/strict');
const { SourceTextModule, SyntheticModule, createContext } = require('node:vm');
const tick = () => new Promise(resolve => setImmediate(resolve));
let metadata = 0, imports = 0;

async function make(id) {
  const opts = { identifier:'fixture:mod', context:createContext({}) };
  const leaf = new SyntheticModule(['key'], function() { this.setExport('key', id + 3); }, opts);
  await leaf.evaluate();
  const a = new SourceTextModule([
    'export { value } from "./b";',
    'export const read = () => import.meta.id;',
    'export const load = async () => (await import("leaf")).key;',
  ].join('\n'), {
    ...opts,
    initializeImportMeta(meta, module) {
      metadata++;
      assert.equal(module, a);
      meta.id = id;
    },
    importModuleDynamically(name, module) {
      imports++;
      assert.equal(name, 'leaf');
      assert.equal(module, a);
      return leaf;
    },
  });
  const b = new SourceTextModule('import { read } from "./a"; export const value = () => read();', opts);
  const root = new SourceTextModule('export * from "./a"; export * as nested from "./b";', opts);
  await root.link(name => ({ './a':a, './b':b })[name]);
  await root.evaluate();
  // Retain only exported closures or the namespace, never the public module.
  return id % 2 ? [root.namespace.value, root.namespace.load] : root.namespace;
}

async function check() {
  const holders = [];
  for (let i = 0; i < 12; i++) holders.push(await make(i));
  await tick();
  global.gc();
  assert.equal(metadata, 0);
  for (let i = 0; i < holders.length; i++) {
    const ns = holders[i];
    const [read, load] = i % 2 ? ns : [ns.nested.value, ns.load];
    assert.equal(read(), i);
    assert.equal(read(), i);
    assert.equal(await load(), i + 3);
    if (i % 4 === 0) {
      await tick();
      global.gc();
    }
  }
  assert.equal(metadata, holders.length);
  assert.equal(imports, holders.length);
  holders.length = 0;
  await tick();
  global.gc();
  console.log(JSON.stringify([metadata, imports]));
}
check().catch(error => { console.error(error); process.exitCode = 1; });
