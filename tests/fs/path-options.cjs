'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');

fs.mkdirSync('dir');
fs.writeFileSync('dir/file', 'hello');
fs.writeFileSync('empty', '');
fs.symlinkSync('file', 'dir/link');

function describe(value) {
  if (Array.isArray(value)) return value.map(describe);
  if (Buffer.isBuffer(value)) return ['bytes', describe(value.toString())];
  return typeof value === 'string' ? value.replaceAll(process.cwd(), '$cwd') : value;
}
async function check(mode, op, args, index, opts) {
  let later = false;
  const writing = op === 'writeFile' || op === 'appendFile';
  if (writing) fs.writeFileSync('output', 'seed');
  const row = [mode, op, index];
  try {
    let result;
    if (mode === 'sync') result = fs[op + 'Sync'](...args, opts);
    else if (mode === 'callback') {
      result = await new Promise((resolve, reject) => {
        fs[op](...args, opts, (error, value) => error ? reject(error) : resolve(value));
        later = true;
      });
    } else {
      const pending = fs.promises[op](...args, opts);
      later = true;
      result = await pending;
    }
    if (op === 'opendir') { result.closeSync(); result = 'closed'; }
    if (op === 'stat' || op === 'lstat') result = result.isFile();
    row.push('ok', describe(result));
  } catch (error) {
    row.push('error', later, error.name, error.code, describe(String(error)));
  }
  if (writing) row.push(fs.readFileSync('output', 'utf8'));
  console.log(JSON.stringify(row));
}
async function run() {
  const operations = {
    readFile: ['dir/file'], writeFile: ['output', 'abc'], appendFile: ['output', 'abc'],
    readlink: ['dir/link'], realpath: ['dir/link'], readdir: ['dir'], opendir: ['dir'],
    stat: ['dir/file'], lstat: ['dir/file']
  };
  const options = [false, 1, 'buffer', 'unknown', { encoding: 'utf8' },
    { encoding: 0 }, { encoding: false }, { encoding: {} },
    { signal: null }, { encoding: null, signal: 'invalid' }];
  for (const mode of ['sync', 'callback', 'promise']) {
    for (const [op, args] of Object.entries(operations)) {
      for (const [index, opts] of options.entries()) await check(mode, op, args, index, opts);
    }
    // A text codec is only needed once bytes are read or a string is written.
    for (const file of ['empty', 'missing']) {
      await check(mode, 'readFile', [file], file, { encoding: 'buffer' });
    }
    await check(mode, 'writeFile', ['output', Buffer.from('raw')], 'bytes', { encoding: 'buffer' });
  }
  assert.equal(fs.readFileSync('output', 'utf8'), 'raw');
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
