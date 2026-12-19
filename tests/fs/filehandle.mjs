import fs from 'node:fs';
import { appendFile, open, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
const path = pathToFileURL(process.cwd() + '/data.bin');
async function* chunks() {
  yield 'alpha';
  await new Promise(resolve => setImmediate(resolve));
  yield new Uint8Array([0, 127, 255]);
}
await writeFile(path, chunks(), { flush: true });
await appendFile(path, ['β', Buffer.from('gamma')]);
const file = await open(path, 'a');
await file.appendFile(chunks());
await file.close();
console.log((await readFile(path)).toString('hex'));
for (const byob of [false, true]) {
  const source = await open(path);
  const stream = source.readableWebStream({ autoClose: byob });
  try { source.readableWebStream(); } catch (e) { console.log(e.name, e.code); }
  const reader = byob ? stream.getReader({ mode: 'byob' }) : stream.getReader();
  const data = [];
  for (;;) {
    const { done, value } = await reader.read(byob ? new Uint8Array(3) : undefined);
    if (done) break;
    data.push(value);
  }
  reader.releaseLock();
  console.log(Buffer.concat(data).equals(fs.readFileSync(path)), source.fd === -1);
  await source.close();
  try { source.readableWebStream(); } catch (e) { console.log(e.name, e.code); }
}
const stopped = await open(path);
await stopped.readableWebStream({ autoClose: true }).cancel();
console.log(stopped.fd === -1);
const abort = new AbortController();
abort.abort();
try { await writeFile(path, chunks(), { signal: abort.signal }); }
catch (e) { console.log(e.name, e.code); }
await writeFile('lines', 'one\r\n\n二\rthree');
const lines = await open('lines');
const values = [];
for await (const line of lines.readLines({ highWaterMark: 2 })) values.push(line);
console.log(JSON.stringify(values));
await lines.close();
console.log('done');
