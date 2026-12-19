'use strict';
const repl = require('node:repl');
const { PassThrough } = require('node:stream');
const input = new PassThrough();
const output = new PassThrough().setEncoding('utf8');
const r = repl.start({ input, output, terminal:false, prompt:'', ignoreUndefined:true });
r.defineCommand('twice', {
  help:'Double the argument',
  action(value) { this.output.write(String(+value * 2) + '\n'); this.displayPrompt(); },
});
let resets = 0;
r.on('reset', () => ++resets);
r.on('exit', () => console.log(JSON.stringify([output.read(), resets, r.closed])));
input.write('const n = 7\n.twice 9\nn + 1\n.clear\ntypeof n\n');
input.write('await Promise.resolve(12)\n');
setImmediate(() => input.end('21 + 21\n'));
