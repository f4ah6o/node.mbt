// Flags: --experimental-vfs
import assert from 'node:assert/strict';
import { createReadStream, createWriteStream, readFileSync, writeFileSync } from 'node:fs';
import { appendFile, open, readFile, readdir } from 'node:fs/promises';
import { ComposableProvider, MemoryProvider, create } from 'node:vfs';

const lower = new MemoryProvider();
lower.mkdirSync('/docs');
lower.writeFileSync('/docs/guide', 'lower');
lower.setReadOnly();
const upper = new MemoryProvider();
const view = create(new ComposableProvider([upper, lower]), { emitExperimentalWarning: false });
const mount = view.mount();
const file = mount + '/docs/guide';
assert.equal(readFileSync(file, 'utf8'), 'lower');
await appendFile(file, ' edited');
assert.equal(await readFile(file, 'utf8'), 'lower edited');
assert.equal(lower.readFileSync('/docs/guide', 'utf8'), 'lower');
assert.deepEqual(await readdir(mount + '/docs'), ['guide']);

const handle = await open(file, 'r');
const closed = [];
handle.on('close', () => closed.push('close'));
const stream = handle.createReadStream({ start: 1, end: 3 });
let text = '';
for await (const chunk of stream) text += chunk;
assert.equal(text, 'owe');
assert.deepEqual(closed, ['close']);
await handle.close();
assert.equal(handle.fd, -1);

const sentinel = process.cwd() + '/guard';
writeFileSync(sentinel, 'untouched');
const escaped = mount + '/..'.repeat(mount.split('/').filter(Boolean).length) + sentinel;
async function checkFailure(path, write) {
  const events = [];
  const stream = write ? createWriteStream(path) : createReadStream(path);
  await new Promise(resolve => {
    stream.on('error', error => events.push(error.code, error.syscall));
    stream.on('close', () => { events.push('close'); resolve(); });
    if (write) stream.end('bad');
    else stream.resume();
    events.push('return');
  });
  assert.deepEqual(events, ['return', 'ENOTDIR', 'open', 'close']);
}
await checkFailure(escaped, false);
await checkFailure(escaped, true);
view.unmount();
await checkFailure(file, false);
await checkFailure(file, true);
assert.equal(readFileSync(sentinel, 'utf8'), 'untouched');
console.log('done');
