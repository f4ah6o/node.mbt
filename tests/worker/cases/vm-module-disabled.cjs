'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
for (const key of ['Module', 'SyntheticModule', 'SourceTextModule'])
  assert.equal(Object.hasOwn(vm, key), false);

async function disabled() {
  let called = false;
  const script = new vm.Script('import("fixture")', { importModuleDynamically() { called = true; } });
  await assert.rejects(script.runInThisContext(), {code:'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG'});
  assert.equal(called, false);
  console.log('module constructors hidden, callback disabled');
}
disabled().catch(error => { console.error(error); process.exitCode = 1; });
