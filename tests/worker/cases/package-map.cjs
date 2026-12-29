'use strict';
const { Worker } = require('node:worker_threads');
const { writeFileSync, mkdirSync } = require('node:fs');
for (const name of ['first', 'second']) {
  mkdirSync(name);
  writeFileSync(name + '/index.js', 'module.exports=' + JSON.stringify(name));
  writeFileSync(name + '.json', JSON.stringify({ packages: {
    app: { url: '.', dependencies: { dep: 'leaf' } }, leaf: { url: './' + name },
  }}));
}
const body = `
  const results = [process.execArgv];
  process.on('warning', w => results.push(w.name));
  try { results.push(require('dep')); }
  catch (e) { results.push(e.code); }
  setImmediate(() => require('node:worker_threads').parentPort.postMessage(results));
`;
const map = '--experimental-package-map';
async function trial(flags, defaults = '') {
  const output = [];
  try {
    const worker = new Worker(body, {
      eval: true, env: { NODE_OPTIONS: defaults }, execArgv: ['--no-warnings', ...flags],
    });
    worker.on('message', message => output.push(message));
    worker.on('error', e => output.push([e.name, e.code, e.message]));
    output.push(await new Promise(resolve => worker.on('exit', resolve)));
  } catch (e) { output.push([e.name, e.code, e.message]); }
  console.log(JSON.stringify([flags, defaults, output]));
}
(async () => {
  await trial([]);
  await trial([map, 'first.json']);
  await trial([map + '=second.json']);
  await trial([], map + '=first.json');
  await trial([map, 'second.json'], map + '=first.json');
  await trial([map, 'first.json', map + '=second.json']);
  await trial([map + '=']);
  await trial([map]);
  await trial(['--no-experimental-package-map']);
})().catch(error => { console.error(error); process.exitCode = 1; });
