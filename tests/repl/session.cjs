'use strict';
const repl = require('node:repl');
const { PassThrough } = require('node:stream');
const vm = require('node:vm');
const readline = require('node:readline');
const input = new PassThrough();
const output = new PassThrough().setEncoding('utf8');
const r = repl.start({ input, output, terminal:false, prompt:'js> ' });
console.log(r instanceof repl.REPLServer, r instanceof readline.Interface,
            vm.isContext(r.context), r.context.console instanceof console.Console,
            r.context.console !== console, r.context.Object !== Object);
const step = () => new Promise(done => setImmediate(done));
(async () => {
  for (const line of [
    'let n = 5', 'n * 3', '_ + 2', 'const fn = x => {', 'return x + n', '}',
    'fn(7)', '{ sum: fn(3) }', 'console.log("value", fn(9))',
    'const y = await Promise.resolve(fn(15))', 'y', 'throw new Error("bad")',
    '_error.message', 'throw null', 'throw false', 'throw 0', '_ = 30', '_',
    '.clear', 'typeof n', 'require("node:path").join("a","b")', '.exit',
  ]) {
    input.write(line + '\n');
    await step();
    console.log(JSON.stringify([line, output.read(), r.getPrompt(), !!r.closed]));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
