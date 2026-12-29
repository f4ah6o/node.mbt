'use strict';
const { PassThrough } = require('node:stream');
const { createInterface } = require('node:readline');
const { createInterface: promises } = require('node:readline/promises');

process.env.TERM = 'dumb';
for (const create of [createInterface, promises]) {
  const input = new PassThrough();
  const output = new PassThrough();
  const events = [];
  input.setRawMode = value => events.push(['raw', value]);
  output.isTTY = true;
  output.columns = 32;
  output.on('data', chunk => events.push(['echo', String(chunk)]));
  const rl = create({ input, output, prompt: 'name? ', terminal: true, crlfDelay: Infinity });
  rl.on('SIGINT', () => events.push(['interrupt', rl.line, rl.cursor]));
  rl.on('line', text => events.push(['line', text]));
  rl.on('close', () => events.push(['closed', rl.line, rl.cursor]));
  rl.prompt();
  rl.write('雪');
  rl.write(null, { name: 'left' });
  rl.write('Z');
  rl.write(null, { name: 'escape' });
  rl.write(null, { ctrl: true, name: 'c' });
  rl.write(null, { name: 'return' });
  rl.write(null, { name: 'enter' });
  rl.write('dog');
  rl.write(null, { ctrl: true, name: 'd' });
  if (!rl.closed) rl.close();
  console.log(JSON.stringify(events));
}
