import assert from 'node:assert/strict';
import * as api from 'node:vm';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';

const on = '--experimental-vm-modules';
const off = '--no-experimental-vm-modules';
async function inspect() {
  assert.equal(api.SourceTextModule, api.default.SourceTextModule);
  if (!api.SourceTextModule) return ['disabled', process.execArgv];
  const mod = new api.SourceTextModule('export const name = import.meta.id;', {
    identifier:'fixture:esm',
    initializeImportMeta(meta, module) { meta.id = module.identifier; },
  });
  await mod.link(() => {});
  await mod.evaluate();
  return [mod.namespace.name, process.execArgv];
}
function observe(execArgv) {
  return new Promise((resolve, reject) => {
    const task = new Worker(new URL(import.meta.url), {execArgv});
    let value;
    task.once('message', data => { value = data; });
    task.once('error', reject);
    task.once('exit', code => code === 0 ? resolve(value) : reject(new Error('worker failed')));
  });
}
if (isMainThread) {
  const result = await inspect();
  for (const flag of [on, off]) assert(process.allowedNodeEnvironmentFlags.has(flag));
  assert.equal(result[0], 'fixture:esm');
  const startup = process.execArgv.slice();
  process.execArgv.push(off);
  assert.deepEqual(await observe(), ['fixture:esm', startup]);
  assert.deepEqual(await observe([]), ['disabled', []]);
  assert.deepEqual(await observe([on, off]), ['disabled', [on, off]]);
  assert.deepEqual(await observe([off, on, '--no-warnings']), ['fixture:esm', [off, on, '--no-warnings']]);
  console.log(JSON.stringify([result[0], startup]));
} else {
  parentPort.postMessage(await inspect());
}
