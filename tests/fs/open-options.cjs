'use strict';
const fs = require('node:fs');

const cases = [];
for (const file of ['item', null]) {
  for (const flags of ['r', 'bad', 0x100000000]) {
    for (const mode of [0o600, -1, 'bad']) cases.push(['open', file, flags, mode]);
  }
}
for (const file of ['dir', null]) {
  for (const options of [false, true, -1, 'bad', { mode: null }, { mode: 1.5 },
    { mode: false }, { mode: 'bad' }, { recursive: 1 }]) {
    cases.push(['mkdir', file, options]);
  }
}

async function run() {
  fs.writeFileSync('item', 'content');
  for (const mode of ['sync', 'callback', 'promise']) {
    for (const [index, [op, ...args]] of cases.entries()) {
      let deferred = false;
      try {
        let value;
        if (mode === 'sync') value = fs[op + 'Sync'](...args);
        else if (mode === 'callback') {
          value = await new Promise((resolve, reject) => {
            fs[op](...args, (error, result) => error ? reject(error) : resolve(result));
            deferred = true;
          });
        } else {
          const pending = fs.promises[op](...args);
          deferred = true;
          value = await pending;
        }
        if (op === 'open') {
          if (mode === 'promise') await value.close();
          else fs.closeSync(value);
        } else fs.rmdirSync('dir');
        console.log(mode, op, index, 'ok');
      } catch (error) {
        console.log(mode, op, index, deferred, error.code, String(error));
      }
    }
  }
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
