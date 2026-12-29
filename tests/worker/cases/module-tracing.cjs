'use strict';
const { Worker } = require('node:worker_threads');
const { writeFileSync } = require('node:fs');
writeFileSync('tla.mjs', 'if (false) {await 42;}');
const body = `
  const { parentPort } = require('node:worker_threads');
  const seen = [];
  process.on('warning', w => seen.push([w.name, w.code, w.message.replaceAll(process.cwd(), '<cwd>')]));
  try { require('./tla.mjs'); }
  catch (e) { seen.push([e.code, e.topLevelAwaitLocations?.map(t => [t.line, t.column, t.sourceLine])]); }
  setImmediate(() => parentPort.postMessage([process.execArgv, seen]));
`;
async function probe(flags, nodeOptions = '') {
  try {
    const w = new Worker(body, {
      eval:true, execArgv:['--no-warnings', ...flags], env:{ NODE_OPTIONS:nodeOptions },
    });
    const logs = [];
    w.on('error', e => logs.push(['error', e.name, e.code, e.message]));
    w.on('message', m => logs.push(m));
    const code = await new Promise(resolve => w.on('exit', resolve));
    console.log(JSON.stringify([flags, nodeOptions, code, logs]));
  } catch (e) {
    console.log(JSON.stringify([flags, nodeOptions, 'throw', e.name, e.code, e.message]));
  }
}
(async () => {
  const trace = '--trace-require-module';
  for (const flags of [
    ['--experimental-print-required-tla'], ['--no-experimental-print-required-tla'],
    [trace + '=all'], [trace, 'no-node-modules'], [trace + '=bad'], [trace], [trace + '='],
    [trace + '=bad', trace + '=all'], ['--no-trace-require-module'], ['--no-extra-info-on-fatal-exception'],
  ]) await probe(flags);
  await probe([trace + '=all'], trace + '=bad');
  await probe([trace + '=bad'], trace + '=all');
  await probe([trace + '=no-node-modules'], trace + '=all');
})().catch(e => { console.error(e); process.exitCode = 1; });
