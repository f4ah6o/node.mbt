import fs from 'node:fs';
import { AsyncLocalStorage, createHook } from 'node:async_hooks';

const context = new AsyncLocalStorage();
const resources = new Map();
const hook = createHook({
  init(id, type) {
    if (/^(FSREQ|FILEHANDLE|DIRHANDLE)/.test(type)) resources.set(id, { type, enter: 0, leave: 0 });
  },
  before(id) { if (resources.has(id)) ++resources.get(id).enter; },
  after(id) { if (resources.has(id)) ++resources.get(id).leave; },
}).enable();
async function record(name, action) {
  resources.clear();
  const result = await context.run(name, action);
  console.log(name, [...resources.values()].map(x => x.type + ':' + x.enter + '/' + x.leave).join(','));
  return result;
}
await record('write', () => fs.promises.writeFile('source', '0123456789'));
await record('callback', () => new Promise((resolve, reject) => {
  fs.readFile('source', 'utf8', (error, value) => {
    if (error) return reject(error);
    if (context.getStore() !== 'callback') return reject(new Error('lost callback context'));
    console.log(value);
    resolve();
  });
}));
await record('read', () => fs.promises.readFile('source'));
await record('flush', () => fs.promises.appendFile('source', 'extra', { flush: true }));
const handle = await record('open', () => fs.promises.open('source', 'r+'));
await record('stat', () => handle.stat());
await record('read-view', () => handle.read(Buffer.alloc(2)));
await record('readv', () => handle.readv([Buffer.alloc(1), Buffer.alloc(2)]));
await record('write-view', () => handle.write(Buffer.from('a'), 0, 1, 0));
await record('writev', () => handle.writev([Buffer.from('b')], 1));
const tail = await record('remaining', () => handle.readFile('utf8'));
console.log(tail);
await record('close', () => handle.close());
const dir = await record('opendir', () => fs.promises.opendir('.'));
await record('entry', () => dir.read());
await record('closedir', () => dir.close());
hook.disable();
console.log('done');
