const fs = require('node:fs');
const { Worker } = require('node:worker_threads');
const assert = require('node:assert/strict');

fs.mkdirSync('node_modules/select-entry', { recursive: true });
fs.writeFileSync('node_modules/select-entry/package.json', JSON.stringify({
  name: 'select-entry', exports: { development: './dev.cjs', default: './fallback.cjs' },
}));
fs.writeFileSync('node_modules/select-entry/dev.cjs', 'module.exports = "selected";');
fs.writeFileSync('node_modules/select-entry/fallback.cjs', 'module.exports = "fallback";');
fs.writeFileSync('first.cjs', 'globalThis.order = [require("select-entry")];');
fs.writeFileSync('second.mjs', 'await Promise.resolve(); globalThis.order.push("imported");');
fs.writeFileSync('nested.cjs', `
  const { parentPort } = require('node:worker_threads');
  parentPort.postMessage([globalThis.order, process.execArgv]);
`);

const execArgv = ['--conditions=development', '-r', './first.cjs', '--import', './second.mjs'];
async function check(source, evaluate) {
  const worker = new Worker(source, { execArgv, eval: evaluate });
  let result;
  worker.on('message', message => { result = message; });
  const code = await new Promise(resolve => worker.once('exit', resolve));
  assert.equal(code, 0);
  assert.deepEqual(result, [['selected', 'imported'], execArgv]);
  console.log('preloads', JSON.stringify(result));
}
(async () => {
  await check(`
    const { Worker, parentPort } = require('node:worker_threads');
    const nested = new Worker('./nested.cjs');
    nested.on('message', message => parentPort.postMessage(message));
  `, true);
  await check(new URL('data:text/javascript,' + encodeURIComponent(`
    import { parentPort } from 'node:worker_threads';
    parentPort.postMessage([globalThis.order, process.execArgv]);
  `)), false);
  for (const flags of [['--title=worker'], ['--foo', '--bar'], ['--require']]) {
    try { new Worker('', { eval: true, execArgv: flags }); }
    catch (error) { console.log(error.name, error.code, error.message); }
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
