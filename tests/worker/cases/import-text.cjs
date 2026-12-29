'use strict';
const { Worker } = require('node:worker_threads');
const source = `
  const { parentPort } = require('node:worker_threads');
  const result = [process.execArgv];
  process.on('warning', w => result.push(w.name));
  import('data:text/plain,ok', { with: { type: 'text' } })
    .then(m => result.push(m.default), e => result.push(e.name, e.code))
    .finally(() => setImmediate(() => parentPort.postMessage(result)));
`;
async function trial(flags, defaults = '') {
  const output = [];
  try {
    const worker = new Worker(source, {
      eval: true, execArgv: ['--no-warnings', ...flags], env: { NODE_OPTIONS: defaults },
    });
    worker.on('message', value => output.push(value));
    worker.on('error', e => output.push([e.name, e.code, e.message]));
    output.push(await new Promise(resolve => worker.on('exit', resolve)));
  } catch (e) { output.push([e.name, e.code, e.message]); }
  console.log(JSON.stringify([flags, defaults, output]));
}
(async () => {
  const on = '--experimental-import-text';
  const off = '--no-experimental-import-text';
  await trial([]);
  await trial([on]);
  await trial([], on);
  await trial([off], on);
  await trial([on], off);
  await trial([on, off]);
  await trial([on + '=true']);
})().catch(error => { console.error(error); process.exitCode = 1; });
