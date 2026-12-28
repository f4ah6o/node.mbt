'use strict';
const fs = require('node:fs');
const { promisify } = require('node:util');
const trace = require('node:trace_events').createTracing({ categories: ['node.fs.async'] });

(async () => {
  trace.enable();
  await promisify(fs.writeFile)('example', 'first');
  console.log((await promisify(fs.readFile)('example')).toString());
  await fs.promises.writeFile('example', 'second');
  console.log(await fs.promises.readFile('example', 'utf8'));
  try { await fs.promises.readFile('absent'); }
  catch (error) { console.log('read', error.code); }
  try { await promisify(fs.writeFile)('.', 'file'); }
  catch (error) { console.log('write', error.code); }
  trace.disable();
  fs.unlinkSync('example');
})().catch(error => { console.error(error); process.exitCode = 1; });
