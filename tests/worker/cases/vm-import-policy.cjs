'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { Worker, isMainThread, parentPort } = require('node:worker_threads');

async function check() {
  const filename = 'policy.cjs';
  const missing = 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING';
  const flag = missing + '_FLAG';
  const pending = [];
  let calls = 0;
  const callback = () => { calls++; };
  for (const value of [null, false, Symbol('invalid')]) {
    assert.throws(() => new vm.Script('0', { importModuleDynamically: value }),
                  { name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' });
  }
  for (const importModuleDynamically of [undefined, callback]) {
    const options = { filename, importModuleDynamically };
    const code = importModuleDynamically ? flag : missing;
    const script = new vm.Script('s => import(s, { with: {} })', options);
    const load = script.runInThisContext({
      importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    });
    pending.push([load, code]);
    pending.push([vm.compileFunction('return () => import(s)', ['s'], options), code, true]);
    pending.push([vm.runInThisContext('eval("s => import(s)")', options), code]);
    pending.push([vm.runInThisContext('(0, eval)("s => import(s)")', options), missing]);
    pending.push([vm.runInThisContext('Function("s", "return import(s)")', options), missing]);
    pending.push([vm.runInNewContext('s => import(s)', {}, options), code]);
  }
  await new Promise(resolve => setImmediate(resolve));
  let converted = 0;
  const results = [];
  for (const [load, code, nested] of pending.reverse()) {
    const result = load({ toString() {
      converted++;
      return 'data:text/javascript,globalThis.forbiddenImport=true';
    } });
    const promise = nested ? result() : result;
    assert.equal(typeof promise.then, 'function');
    await assert.rejects(promise, error => {
      results.push(error.code);
      return error instanceof TypeError && error.code === code;
    });
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(converted, pending.length);
  assert.equal(calls, 0);
  assert.equal(globalThis.forbiddenImport, undefined);
  return results;
}

(async () => {
  if (!isMainThread) return parentPort.postMessage(await check());
  const expected = await check();
  const worker = new Worker(__filename);
  const actual = await new Promise((resolve, reject) => {
    let data;
    worker.once('error', reject);
    worker.once('message', result => { data = result; });
    worker.once('exit', code => code ? reject(new Error('exit ' + code)) : resolve(data));
  });
  assert.deepEqual(actual, expected);
  console.log(JSON.stringify(actual));
})().catch(error => { console.error(error); process.exitCode = 1; });
