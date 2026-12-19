import { openAsBlobSync, openAsBlob, writeFileSync, renameSync, promises } from 'node:fs';
import { pathToFileURL } from 'node:url';

const emit = (...data) => console.log(JSON.stringify(data));
const input = Buffer.alloc(196671);
for (let i = 0; i < input.length; ++i) input[i] = i % 251;
writeFileSync('sample', input);

for (const open of [openAsBlobSync, openAsBlob]) {
  for (const options of [[], null, { type: 0 }, { type: null }]) {
    let sync = true;
    try {
      const value = open('sample', options);
      sync = false;
      await value;
      emit('unexpected success');
    } catch (error) {
      emit(sync, error.code, error.message);
    }
  }
}

for (const options of [[], null, { autoClose: 0 }, { autoClose: null }]) {
  const handle = await promises.open('sample');
  try {
    for (const value of [options, {}]) {
      try { await handle.readableWebStream(value).cancel(); }
      catch (error) { emit(error.code, error.message); }
    }
  } finally {
    await handle.close();
  }
}
const original = await openAsBlob(pathToFileURL('sample'), { type: 'A/File' });
for (const start of [0.5, 1.5, 2.5, -2.7, Symbol(), 1n]) {
  try { emit(original.slice(start).size); }
  catch (error) { emit(error.code, error.message); }
}
const slice = original.slice(42, -13, 'X/Range').slice(32, -64, 'B/File');
emit(original.type, slice.type, slice.size, Buffer.from(await slice.bytes()).equals(input.subarray(74, -77)));

for (const blob of [original, slice, slice.slice(0, 0)]) {
  const reader = blob.stream().getReader({ mode: 'byob' });
  const sizes = [];
  const pieces = [];
  for (;;) {
    const { done, value } = await reader.read(new Uint8Array(100000));
    if (done) break;
    sizes.push(value.length);
    pieces.push(value);
  }
  emit(blob.size, sizes, Buffer.concat(pieces).equals(await blob.bytes()));
  reader.releaseLock();
}

for (let i = 0; i < 16; ++i) {
  const reader = original.stream().getReader();
  const first = await reader.read();
  if (first.value.length !== 65536) throw new Error('Unexpected chunk size');
  await reader.cancel();
  if (!(await reader.read()).done) throw new Error('Reader was not canceled');
  reader.releaseLock();
}

const detached = openAsBlobSync(Buffer.from('sample'));
renameSync('sample', 'saved');
writeFileSync('sample', 'replacement');
for (const read of [() => detached.bytes(), () => detached.stream().getReader().read()]) {
  try { await read(); emit('unexpected success'); }
  catch (error) { emit(error.name, error.code, error.message); }
}
console.log('done');
