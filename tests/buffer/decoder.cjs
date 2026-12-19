'use strict';

const { StringDecoder } = require('node:string_decoder');
for (const encoding of ['UTF-8', 'ucs-2', 'utf16le', 'base64', 'base64url', 'binary', 'ascii', 'hex']) {
  const decoder = new StringDecoder(encoding);
  const rows = [];
  for (const chunk of ['41e4b8', 'adf0', '9f', '998341', 'ff', '00d8', '01', '00', 'eda0', '80', 'e1']) {
    const decoded = decoder.write(Buffer.from(chunk, 'hex'));
    rows.push([decoded, decoder.lastNeed, decoder.lastTotal, decoder.lastChar.toString('hex')]);
  }
  console.log(JSON.stringify([decoder.encoding, rows, decoder.end(), decoder.end(Buffer.from('q'))]));
}

for (const [encoding, chunks] of [
  ['utf8', ['ef', 'bbbf41', 'f09f', '9983', 'efbbbf', 'ed', 'a0', 'af', 'e0']],
  ['utf-16le', ['ff', 'fe41', '003d', 'd8', '03de', '00d8', '4100', 'ff']],
  ['utf-16be', ['fe', 'ff00', '41d8', '3d', 'de03', 'd800', '0041', 'ff']],
  ['latin1', ['0180', '90', '9f', 'ff']],
]) {
  for (const ignoreBOM of [true, false]) {
    const decoder = new TextDecoder(encoding, { ignoreBOM });
    const rows = chunks.map(chunk => decoder.decode(Buffer.from(chunk, 'hex'), { stream: true }));
    console.log(JSON.stringify([decoder.encoding, decoder.ignoreBOM, decoder.fatal, rows, decoder.decode(),
      decoder.decode(Buffer.from(chunks.join(''), 'hex'))]));
  }
}
const encoder = new TextEncoder();
const text = 'é🙂\ud800!';
for (const n of [0, 1, 2, 4, 5, 6, 9, 10]) {
  const dst = new Uint8Array(n + 2).fill(0xdd);
  const stats = encoder.encodeInto(text, dst.subarray(1, -1));
  console.log(JSON.stringify([n, encoder.encoding, stats.read, stats.written, [...dst], [...encoder.encode(text)]]));
}
