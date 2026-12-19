'use strict';

const { Blob: BlobAlias, File: FileAlias, resolveObjectURL } = require('node:buffer');
async function test() {
  const source = Buffer.from([97, 98, 99]);
  const blob = new Blob(['\ufeff', source.subarray(1), new Blob(['é']), '\r\n☃'], {
    endings: 'native', type: 'TeXT/PlAIn',
  });
  source.fill(0);
  const copy = await blob.bytes();
  copy.fill(0);
  const tail = blob.slice(-3, undefined, 'TEXT/CSV');
  const file = new File([tail], 'hello.csv', { type: tail.type, lastModified: 17 });
  console.log(JSON.stringify([BlobAlias === Blob, FileAlias === File, file instanceof Blob,
    blob.size, blob.type, await blob.text(), [...new Uint8Array(await blob.arrayBuffer())],
    [...await blob.bytes()], tail.type, await file.text(), file.type, file.name, file.lastModified,
    resolveObjectURL('blob:nodedata:absent') === undefined]));
  const digits = new Blob(['0123456789']);
  const slices = [];
  for (const start of [1.5, 2.5, -1.5, -2.5, -2.7, NaN, Infinity, -Infinity, '3.5', null]) {
    slices.push(await digits.slice(start, 8.5).text());
  }
  for (const args of [[1n], [Symbol()], [0, 1n], [0, Symbol()], [0, 4, Symbol()]]) {
    try { digits.slice(...args); } catch (error) { slices.push([error.name, error.code, error.message]); }
  }
  console.log(JSON.stringify(slices));
}
test().catch(error => { console.log('error', error.name, error.code); throw error; });
