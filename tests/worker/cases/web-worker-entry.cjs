'use strict';
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');

if (typeof DedicatedWorkerGlobalScope !== 'undefined') {
  assert.ok(self === globalThis && self instanceof DedicatedWorkerGlobalScope);
  assert.ok(self instanceof WorkerGlobalScope && self instanceof EventTarget);
  assert.ok(location instanceof WorkerLocation);
  assert.ok(navigator instanceof WorkerNavigator);
  assert.equal(String(location), location.href);
  assert.equal(typeof module, 'undefined');
  const log = self.log = [];
  const script = source => 'data:text/javascript,' + encodeURIComponent(source);
  const item = URL.createObjectURL(new Blob(['log.push("blob")'], { type: 'text/javascript' }));
  // Resolution happens for the complete list before script execution.
  importScripts(script('log.push("a"); URL.revokeObjectURL(' + JSON.stringify(item) + ')'), item);
  assert.throws(() => importScripts(script('log.push("b")'), 'file://['), { name: 'SyntaxError' });
  assert.throws(() => importScripts(script('log.push("c")'), 'data:text/plain,'), { name: 'NetworkError' });
  postMessage([name, location.protocol, log]);
  close();
} else {
  async function receive(url, options) {
    const worker = new Worker(url, options);
    if (url.protocol === 'blob:') URL.revokeObjectURL(url.href);
    try {
      return await new Promise((resolve, reject) => {
        worker.onmessage = event => resolve(event.data);
        worker.onerror = event => reject(event.error || new Error(event.message));
      });
    } finally {
      worker.terminate();
    }
  }
  (async () => {
    const classic = await receive(pathToFileURL(__filename), { name: 'classic' });
    assert.deepEqual(classic, ['classic', 'file:', ['a', 'blob', 'c']]);
    const text = new Blob(['postMessage("text")'], { type: 'text/plain' });
    const plain = new URL(URL.createObjectURL(text));
    const original = Object.getOwnPropertyDescriptor(Blob.prototype, 'type');
    const seen = [];
    let rejected;
    try {
      Object.defineProperty(Blob.prototype, 'type', {
        configurable: true, get() { seen.push('type'); return 'text/javascript'; },
      });
      rejected = receive(plain, {});
    } finally {
      Object.defineProperty(Blob.prototype, 'type', original);
    }
    await assert.rejects(rejected, /Failed to fetch the worker script/);
    assert.deepEqual(seen, []);
    const source = [
      'import number from "data:text/javascript,export default 41";',
      'let problem;',
      'try { importScripts() } catch (e) { problem = [e.name, e.code, e.message] }',
      'postMessage([name, typeof require, import.meta.url === location.href, number + 1, problem]);',
    ].join('\n');
    const url = new URL(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
    const esm = await receive(url, { name: 'module', type: 'module' });
    assert.deepEqual(esm, ['module', 'undefined', true, 42,
      ['TypeError', 'ERR_INVALID_STATE', 'Invalid state: importScripts() cannot be used in a module worker']]);
    console.log(JSON.stringify([classic, esm]));
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
