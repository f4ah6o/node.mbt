'use strict';
const readline = require('node:readline');
const { PassThrough } = require('node:stream');
const input = new PassThrough();
const output = new PassThrough();
const rl = new readline.Interface({input, output, crlfDelay:Infinity});
const events = [];
const show = item => events.push(item);
output.on('data', x => show(['prompt', String(x)]));
for (const name of ['line','pause','resume','close']) rl.on(name, value => show([name,value]));
show([rl.getPrompt(),rl.terminal,rl.historySize,rl.tabSize,rl instanceof readline.Interface]);
rl.setPrompt('> input ');
rl.prompt();
rl.pause();
rl.resume();
rl.question('answer? ',function(value) { show(['answer',value,this === rl,rl.getPrompt()]); });
rl.write('question\r');
for (const byte of Buffer.from('\n\n木😀\r\nnext\rthird\u2028fourth\u2029pending')) {
  input.write(Buffer.from([byte]));
}
input.end();
rl.once('close', () => {
  rl.close();
  for (const fn of [() => rl.pause(),() => rl.resume(), () => rl.write('x'),
                    () => rl.prompt(), () => rl.question('x', () => {})]) {
    try { fn(); } catch(e) { show(e.code); }
  }
  console.log(JSON.stringify(events));
  console.log('complete');
});
