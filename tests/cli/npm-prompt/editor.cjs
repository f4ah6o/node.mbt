'use strict';
const { PassThrough } = require('node:stream');
const { read } = require('read');

async function run(name, options, chunks) {
  const input = new PassThrough();
  const output = new PassThrough();
  const data = [];
  output.on('data', chunk => data.push(chunk.toString()));
  const result = read({ input, output, prompt: '色:', terminal: true, ...options });
  for (const chunk of chunks) input.write(chunk);
  try {
    console.log(JSON.stringify([name, await result, data.join('')]));
  } catch (err) {
    console.log(JSON.stringify([name, err.name, err.message, data.join('')]));
  }
}
(async () => {
  await run('edit', { default: 'red', edit:true }, ['\x1b[D', 'i', '\r']);
  await run('history', { history:['blue','black','brown'] }, ['b', '\x1b[A\x1b[A', '\r']);
  await run('completion', { completer: s => [['緑茶', '緑色'], s] }, ['\t', '\t', '\r']);
  await run('groups', { completer: s => [['赤', '', '橙色', '青'], s] }, ['\t', '\t', '\r']);
  await run('cancel', {}, ['no', '\x03']);
  await run('undo', {}, ['ab', '\x1f', '\r']);
  await run('quiet', { silent:true, replace:'*' }, ['abc', '\r']);
  console.log('done');
})().catch(e => { console.error(e); process.exitCode = 1; });
