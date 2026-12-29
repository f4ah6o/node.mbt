'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { Worker, isMainThread, parentPort } = require('node:worker_threads');

async function load() {
  const warnings = [];
  process.on('warning', warning => warnings.push(warning.name));
  const options = { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER };
  const url = 'data:text/javascript,export const intrinsic=Object';
  const main = await import(url);
  for (const seed of [{}, vm.constants.DONT_CONTEXTIFY]) {
    const context = vm.createContext(seed, options);
    const script = new vm.Script('s => import(s)', options);
    const fn = script.runInContext(context);
    const pending = fn(url);
    assert.equal(pending instanceof Promise, false);
    assert.equal(pending instanceof vm.runInContext('Promise', context), true);
    assert.equal(await pending, main);
    assert.equal(main.intrinsic, Object);
    assert.equal(await fn('node:path'), await import('node:path'));
    const compiled = vm.compileFunction('return import(name)', ['name'],
                                        { ...options, parsingContext:context });
    assert.equal(await compiled(url), main);
    await assert.rejects(vm.runInContext('import("node:path")', context),
                         {code:'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING'});
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(warnings, ['ExperimentalWarning']);
  parentPort.postMessage(warnings);
}
if (!isMainThread) load().catch(error => { console.error(error); process.exitCode = 1; });
else {
  const worker = new Worker(__filename, { stderr:true });
  let stderr = '', result;
  worker.stderr.setEncoding('utf8');
  worker.stderr.on('data', chunk => { stderr += chunk; });
  worker.on('message', data => { result = data; });
  worker.on('exit', code => {
    assert.equal(code, 0, stderr);
    assert.match(stderr, /ExperimentalWarning: vm\.USE_MAIN_CONTEXT_DEFAULT_LOADER/);
    assert.deepEqual(result, ['ExperimentalWarning']);
    console.log(JSON.stringify(result));
  });
}
