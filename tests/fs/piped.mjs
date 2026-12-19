import fs from 'node:fs';
const text = data => JSON.stringify(data);
async function read(kind, length, factory) {
  const target = Buffer.alloc(length, 46);
  const options = { buffer: factory ? size => { console.log('size', size); return target; } : target };
  try {
    const result = kind === 'sync' ? fs.readFileSync(0, options) :
      await new Promise((resolve, reject) => {
        fs.readFile(0, options, (error, bytes) => error ? reject(error) : resolve(bytes));
      });
    console.log(text([kind, result.toString(), target.toString(), result.buffer === target.buffer]));
  } catch (error) {
    console.log(text([kind, error.code, error.message, target.toString()]));
  }
}
await read('sync', 3, false);
await read('callback', 2, true);
await read('sync', 0, true);
await read('callback', 32, false);
console.log('done');
