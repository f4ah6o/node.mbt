'use strict';
const fs = require('node:fs');

// A missing entry and an existing non-directory parent have different
// throwIfNoEntry semantics across stat and lstat.
async function run() {
  fs.writeFileSync('item', 'abc');
  fs.symlinkSync('item', 'link');
  const handle = await fs.promises.open('item');
  const options = [
    undefined, {}, null, 4, 'utf8', false, [], { throwIfNoEntry: false },
    { bigint: true }, { bigint: 'true' }, { signal: 'x' }, { encoding: 'unknown' }
  ];
  try {
    for (const method of ['stat', 'lstat', 'fstat']) {
      const paths = method === 'fstat' ? ['fd'] : ['item', 'missing', 'item/sub', 'link'];
      for (const kind of ['sync', 'callback', 'promise']) {
        for (const path of paths) {
          const target = path === 'fd' ? handle.fd : path;
          for (const [i, opts] of options.entries()) {
            const row = [method, kind, path, i];
            let deferred = false;
            try {
              let result;
              if (kind === 'sync') result = fs[method + 'Sync'](target, opts);
              else if (kind === 'promise') {
                result = method === 'fstat' ? await handle.stat(opts) : await fs.promises[method](target, opts);
              } else {
                result = await new Promise((resolve, reject) => {
                  fs[method](target, opts, (err, data) => err ? reject(err) : resolve(data));
                  deferred = true;
                });
              }
              row.push('ok', deferred, result?.constructor.name, typeof result?.size);
            } catch (err) {
              row.push('error', deferred, err.name, err.code, err.message);
            }
            console.log(JSON.stringify(row));
          }
        }
      }
    }
  } finally {
    await handle.close();
  }
  console.log('done');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
