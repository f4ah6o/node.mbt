'use strict';
const assert = require('node:assert/strict');
const { Script, SourceTextModule, SyntheticModule, compileFunction, createContext } = require('node:vm');

async function check() {
  const events = [];
  const leaf = new SyntheticModule(['value'], function() { this.setExport('value', 19); });
  await leaf.evaluate();
  function loader(kind, owner) {
    return async (name, referring, attributes, phase) => {
      assert.equal(referring, owner());
      assert.equal(Object.getPrototypeOf(attributes), null);
      events.push([kind, name, attributes, phase]);
      return kind === 'fn' ? leaf.namespace : leaf;
    };
  }
  const context = createContext({}, {importModuleDynamically:loader('realm', () => context)});
  const RealmPromise = new Script('Promise').runInContext(context);
  const text = '() => import("data", { with: { mode: "test" } })';
  const scripts = [];
  for (let n = 0; n < 2; n++) {
    const options = { filename:'shared.js', importModuleDynamically:loader('script' + n, () => script) };
    const script = new Script(text, options);
    scripts.push(script.runInContext(context));
  }
  for (const fn of scripts.reverse()) {
    const pending = fn();
    assert(pending instanceof RealmPromise);
    assert.equal(await pending, leaf.namespace);
  }
  const fn = compileFunction('return () => import("fn-data")', [], {
    parsingContext:context, importModuleDynamically:loader('fn', () => fn),
  });
  assert.equal(await fn()(), leaf.namespace);
  const mod = new SourceTextModule('export const load = () => import("target");', {
    context, importModuleDynamically:loader('module', () => mod),
  });
  await mod.link(() => {});
  await mod.evaluate();
  assert.equal(await mod.namespace.load(), leaf.namespace);
  const deferred = new Script('Promise.resolve(\'import("async")\').then(eval)');
  assert.equal(await deferred.runInContext(context), leaf.namespace);
  const bad = new Script('import("missing")', { importModuleDynamically:() => ({}) });
  await assert.rejects(bad.runInThisContext(), {code:'ERR_VM_MODULE_NOT_MODULE'});
  assert.equal(events.length, 5);
  console.log(JSON.stringify(events));
}
check().catch(error => { console.error(error); process.exitCode = 1; });
