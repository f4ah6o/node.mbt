import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHook } from 'node:async_hooks';
const fsp = fs.promises;
fs.mkdirSync('tree');
for (const name of ['a', 'b', 'c']) fs.writeFileSync('tree/' + name, name);

const ids = [];
const hook = createHook({ init(id, type) { if (type === 'FILEHANDLE') ids.push(id); } }).enable();
const file = await fsp.open('tree/a');
console.log('getAsyncId', typeof file.getAsyncId);
{
  const id = file.getAsyncId();
  assert.ok(id > 0);
  console.log('open id', ids.includes(id));
  await file.read(Buffer.alloc(1));
  console.log('read id', id === file.getAsyncId());
  await file.close();
  console.log('closed id', id === file.getAsyncId());
}
hook.disable();

for (const mode of ['end', 'return', 'throw', 'unstarted']) {
  const dir = await fsp.opendir('tree', { bufferSize: 1 });
  console.log(mode, typeof dir.entries, dir[Symbol.asyncIterator] === dir.entries);
  const iter = dir.entries();
  if (mode === 'end') {
    const names = [];
    for await (const entry of iter) names.push(entry.name);
    assert.deepEqual(names.sort(), ['a', 'b', 'c']);
  } else if (mode === 'unstarted') {
    const stopped = await iter.return('early');
    console.log(mode, stopped.done, stopped.value);
  } else {
    assert.equal((await iter.next()).done, false);
    if (mode === 'return') {
      const stopped = await iter.return('finished');
      console.log(mode, stopped.done, stopped.value);
    } else {
      const cancelled = new Error('cancel enumeration');
      await assert.rejects(iter.throw(cancelled), e => e === cancelled);
    }
  }
  try {
    const entry = await dir.read();
    console.log(mode, 'read again', entry?.isFile());
    await dir.close();
  } catch (e) { console.log(mode, e.code); }
}
console.log('done');
