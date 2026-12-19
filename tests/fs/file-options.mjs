import fs from 'node:fs';
const print = (...values) => console.log(JSON.stringify(values));
fs.writeFileSync('input', 'abcde');
const cancelled = AbortSignal.abort('cancelled');

async function execute(operation, kind, options) {
  const args = operation === 'readFile' ? ['input', options] : ['output', 'x', options];
  if (kind === 'sync') return fs[operation + 'Sync'](...args);
  if (kind === 'promise') return fs.promises[operation](...args);
  return new Promise((resolve, reject) => {
    fs[operation](...args, (error, value) => error ? reject(error) : resolve(value));
  });
}
for (const method of ['readFile', 'writeFile', 'appendFile']) {
  for (const kind of ['sync', 'callback', 'promise']) {
    for (const options of [
      { signal: null }, { signal: {} }, { signal: cancelled }, { signal: { aborted: false } },
      { flush: 1 }, { flush: null }, { mode: '0o644' }, { flag: 'unknown' }
    ]) {
      try {
        const result = await execute(method, kind, options);
        print(method, kind, 'ok', result?.toString());
      } catch (error) {
        print(method, kind, error.name, error.code, error.message);
      }
    }
  }
}

for (const buffer of [null, new ArrayBuffer(5), () => null, () => undefined,
                      () => Buffer.alloc(4), Buffer.alloc(3), new DataView(new ArrayBuffer(2))]) {
  for (const kind of ['sync', 'callback', 'promise']) {
    try { await execute('readFile', kind, { buffer }); }
    catch (error) { print(kind, error.name, error.code, error.message); }
  }
}
for (const flag of [null, false, {}, 1n]) {
  try { fs.closeSync(fs.openSync('input', flag)); print('opened'); }
  catch (error) { print(error.code, error.message); }
}
print(fs.readFileSync('output', 'utf8'));
console.log('done');
