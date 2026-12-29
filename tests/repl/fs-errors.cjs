'use strict';
const { PassThrough } = require('node:stream');
const { start } = require('node:repl');
const input = new PassThrough();
const output = new PassThrough();
let transcript = '';
output.on('data', chunk => { transcript += chunk; });
const session = start({ input, output, terminal: false, preview: false, prompt: '>' });
for (const expr of [
  "fs.readdirSync('missing-dir')", '_error.code', '_error.syscall',
  "fs.statSync('missing-file')", '_error.path', '_error.errno',
]) session.write(expr + '\n');
setImmediate(() => {
  // Line numbers and adapter URLs differ between V8 and QuickJS. Retain
  // the displayed public method, the error header, and every error field.
  console.log(transcript.replace(/^( +at Object\.\w+) \(node:[^\n)]+\)/gm, '$1'));
  session.close();
});
