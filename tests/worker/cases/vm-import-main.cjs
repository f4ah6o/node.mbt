'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { pathToFileURL } = require('node:url');
const { Worker, isMainThread, parentPort } = require('node:worker_threads');

async function check() {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'worker-import-'));
  const warnings = [];
  process.on('warning', warning => warnings.push([warning.name, warning.message]));
  try {
    const options = {
      filename: path.join(dir, 'runner.cjs'),
      importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    };
    const file = path.join(dir, 'value.mjs');
    fs.writeFileSync(file, 'globalThis.loads=(globalThis.loads||0)+1; export default 42');
    fs.writeFileSync(path.join(dir, 'data.json'), '{"n":7}');
    const script = new vm.Script("() => import('./value.mjs')", options);
    const load = script.runInThisContext();
    const nested = vm.compileFunction("return () => import('./value.mjs')", [], options)();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(warnings.length, 0);
    const first = await load();
    assert.equal(first.default, 42);
    assert.equal(await nested(), first);
    assert.equal(await import(pathToFileURL(file)), first);
    const builtin = await vm.runInThisContext("import('node:path')", options);
    assert.equal(builtin.default, path);
    const json = await vm.runInThisContext("import('./data.json', { with: { type: 'json' } })", options);
    assert.equal(json.default.n, 7);
    await assert.rejects(vm.runInThisContext("import('./absent.mjs')", options),
                         { code: 'ERR_MODULE_NOT_FOUND' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(globalThis.loads, 1);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][0], 'ExperimentalWarning');
    return [first.default, json.default.n, warnings];
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

(async () => {
  if (!isMainThread) return parentPort.postMessage(await check());
  const worker = new Worker(__filename, { stderr: true });
  let data, stderr = '';
  worker.stderr.setEncoding('utf8');
  const finished = new Promise((resolve, reject) => {
    worker.stderr.on('data', chunk => { stderr += chunk; });
    worker.stderr.once('end', resolve);
    worker.stderr.once('error', reject);
  });
  const exited = new Promise((resolve, reject) => {
    worker.once('message', result => { data = result; });
    worker.once('error', reject);
    worker.once('exit', code => code ? reject(new Error('exit ' + code)) : resolve());
  });
  await Promise.all([exited, finished]);
  assert.equal(data[0], 42);
  assert.match(stderr, /ExperimentalWarning: vm\.USE_MAIN_CONTEXT_DEFAULT_LOADER/);
  console.log(JSON.stringify(data));
  process.stdout.write(stderr.replace('(node:' + process.pid + ')', '(node:PID)'));
})().catch(error => { console.error(error); process.exitCode = 1; });
