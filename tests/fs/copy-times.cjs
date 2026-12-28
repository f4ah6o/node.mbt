'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');

const mtime = path => fs.statSync(path, { bigint: true }).mtimeNs;
const input = ['tree/child/file', 'tree/child', 'tree'];
fs.mkdirSync('tree/child', { recursive: true });
fs.writeFileSync(input[0], 'contents');
for (const path of input) fs.utimesSync(path, 1624000000.123456, 1624000000.123456);
const precise = mtime(input[0]);
const date = fs.statSync(input[0]).mtime;
fs.writeFileSync('clock', '');
fs.utimesSync('clock', date, date);
const rounded = mtime('clock');
assert.notEqual(precise, rounded);

function copy(api, source, destination, extras) {
  const options = { recursive: true, preserveTimestamps: true, ...extras };
  if (api === 'sync') return fs.cpSync(source, destination, options);
  if (api === 'promise') return fs.promises.cp(source, destination, options);
  return new Promise((resolve, reject) => {
    fs.cp(source, destination, options, error => error ? reject(error) : resolve());
  });
}

async function main() {
  for (const api of ['sync', 'callback', 'promise']) {
    const file = api + '-file';
    await copy(api, input[0], file);
    assert.equal(mtime(file), rounded);
    await copy(api, input[0], file);
    assert.equal(mtime(file), api === 'sync' ? precise : rounded);
    for (const mode of ['new', 'filtered', 'merge', 'dereference']) {
      const output = api + '-' + mode;
      if (mode === 'merge') fs.mkdirSync(output);
      const options = mode === 'filtered' ? { filter: () => true } :
        { dereference: mode === 'dereference' };
      await copy(api, 'tree', output, options);
      const observed = input.map(path => mtime(path.replace('tree', output)));
      const nested = mode === 'filtered' || (api !== 'sync' && mode === 'dereference') ?
        rounded : precise;
      const root = api !== 'sync' && mode === 'merge' ? rounded : nested;
      assert.deepEqual(observed, [nested, nested, root]);
      console.log(output, observed.map(String).join(','));
    }
  }
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
