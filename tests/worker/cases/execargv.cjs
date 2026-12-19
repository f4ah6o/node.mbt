'use strict';
const { Worker, isMainThread, parentPort } = require('node:worker_threads');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const code = `
  const { parentPort } = require('node:worker_threads');
  parentPort.postMessage([
    __filename, __dirname, module.id, module.path, process.argv.slice(1), process.execArgv,
    process.features.typescript, process.sourceMapsEnabled, process._eval.startsWith('\\n'),
  ]);
`;

function run(source, options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(source, options);
    const messages = [];
    worker.on('message', value => messages.push(value));
    worker.on('error', reject);
    worker.on('exit', code => {
      if (code || messages.length !== 1) reject(new Error('worker result ' + code));
      else resolve(messages[0]);
    });
  });
}
function rejectedEntry(source, execArgv) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(source, { execArgv });
    let failure;
    worker.once('error', error => { failure = [error.name, error.code, error.message]; });
    worker.on('message', () => reject(new Error('unexpected entry execution')));
    worker.once('exit', code => {
      if (code !== 1 || failure?.[1] !== 'ERR_INPUT_TYPE_NOT_ALLOWED')
        return reject(new Error('expected entry error, got ' + JSON.stringify([code, failure])));
      resolve([code, ...failure]);
    });
  });
}
async function main() {
  const flags = ['--enable_source_maps', '--disable-warning', 'ExperimentalWarning',
    '--input-type=module', '--input-type', 'commonjs', '--eval', 'throw new Error("wrong entry")'];
  const record = await run(code, { eval: true, argv: ['α', '--flag'], execArgv: flags });
  assert.deepEqual(record.slice(0, 4), ['[worker eval]', '.', '[worker eval]', '.']);
  assert.deepEqual(record[5], flags);
  assert.equal(record[7], true);
  console.log(JSON.stringify(record));
  console.log(JSON.stringify(await run(code, {
    eval: true, execArgv: ['--strip-types', '--no-experimental-strip-types', '--', '--bad'],
  })));
  console.log(JSON.stringify(await run(__filename, {
    execArgv: ['--input-type=module', '--no-strip-types'], argv: ['arg'],
  })));
  fs.writeFileSync('entry.mjs', `
    import { parentPort } from 'node:worker_threads';
    parentPort.postMessage([process.execArgv, import.meta.url.endsWith('/entry.mjs')]);`);
  fs.writeFileSync('preload.mjs', 'globalThis.wasPreloaded = true;');
  console.log(JSON.stringify(await run('./entry.mjs', { execArgv: ['--strip-types'] })));
  // Only the file-based ESM loading path rejects an explicit input type.
  // --import also takes a CommonJS file through that path.
  console.log(JSON.stringify(await rejectedEntry('./entry.mjs', ['--input-type=commonjs'])));
  console.log(JSON.stringify(await rejectedEntry(__filename,
    ['--input-type=module', '--import=./preload.mjs'])));
  const url = new URL('data:text/javascript,' + encodeURIComponent(`
    import { parentPort } from 'node:worker_threads';
    parentPort.postMessage([process.execArgv, import.meta.url.startsWith('data:'), globalThis.wasPreloaded]);`));
  console.log(JSON.stringify(await run(url,
    { execArgv: ['--input-type=commonjs', '--import=./preload.mjs'] })));
  const errors = [];
  for (const execArgv of [['--input-type=invalid'], ['--input-type='], ['--input-type'],
    ['--disable-warning', '--no-warnings'], ['--require='], ['--eval'], ['--bad', '--worse']]) {
    try { new Worker('', { eval: true, execArgv }); }
    catch (error) { errors.push([error.name, error.code, error.message]); }
  }
  assert.equal(errors.length, 7);
  console.log(JSON.stringify(errors));
}
if (isMainThread) main().catch(error => { console.error(error); process.exitCode = 1; });
else parentPort.postMessage([process.execArgv, process.argv.slice(2), process.features.typescript]);
