import { appendFileSync, openAsBlob, openAsBlobSync, writeFileSync } from 'node:fs';
const data = Buffer.alloc(131301, 0x41);
data.set(Buffer.from('hello!'));
writeFileSync('blob', data);
for (const input of [openAsBlobSync('blob', { type: 'A/B' }), await openAsBlob('blob', { type: 'C/D' })]) {
  const slice = input.slice(1, 6, 'A/B');
  console.log(input instanceof Blob, input.size, input.type, slice.type, await slice.text());
  console.log(await new Blob(['=', slice]).text());
  const chunks = [];
  for await (const chunk of input.stream()) chunks.push(chunk);
  console.log(Buffer.concat(chunks).equals(data), Buffer.from(await input.arrayBuffer()).equals(data));
}
const original = await openAsBlob('blob');
const body = original.slice(-4);
appendFileSync('blob', 'x');
for (const value of [original, body]) {
  try { await value.text(); } catch (e) { console.log(e.name, e.code); }
}
try { await openAsBlob('not-there'); } catch (e) { console.log(e.code, e.syscall); }
console.log('done');
