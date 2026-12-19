import fs from 'node:fs';
import { isMarkedAsUntransferable } from 'node:worker_threads';

const report = (label, bytes) => {
  const store = bytes.buffer;
  console.log(label, bytes.length, store.byteLength,
    isMarkedAsUntransferable(store), bytes.every(value => value === 42));
};
const callbackRead = path => new Promise((resolve, reject) => {
  fs.readFile(path, (error, value) => error ? reject(error) : resolve(value));
});
for (const length of [0, 3, 32767, 32768, 524291]) {
  fs.writeFileSync('file', Buffer.alloc(length, 42));
  report('sync', fs.readFileSync('file'));
  report('callback', await callbackRead('file'));
  report('promises', await fs.promises.readFile('file'));
  for (const kind of ['sync-fd', 'callback-fd', 'file-handle']) {
    const handle = await fs.promises.open('file', 'r');
    try {
      await handle.read(Buffer.alloc(2));
      const bytes = kind === 'file-handle' ? await handle.readFile() :
        kind === 'callback-fd' ? await callbackRead(handle.fd) : fs.readFileSync(handle.fd);
      report(kind, bytes);
    } finally {
      await handle.close();
    }
  }
}
console.log('done');
