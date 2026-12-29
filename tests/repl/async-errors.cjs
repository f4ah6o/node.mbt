'use strict';
const assert = require('node:assert/strict');
const repl = require('node:repl');
const { PassThrough } = require('node:stream');

const input = new PassThrough();
const output = new PassThrough();
const session = repl.start({
  input, output, prompt:'', terminal:false, preview:false, useColors:false,
  replMode:repl.REPL_MODE_STRICT,
});
const previous = Error.prepareStackTrace;
const samples = [
  'function direct(){throw new Error("direct")} direct()',
  'setImmediate(() => { throw new Error("plain") }); undefined',
  'setImmediate(function named(){throw new Error("named")}); undefined',
  'function nested(){throw new Error("deep")} setImmediate(nested); undefined',
  'setTimeout(() => { throw new Error("timeout") }, 1); undefined',
  'process.nextTick(() => { throw new Error("tick") }); undefined',
  'queueMicrotask(() => { throw new Error("microtask") }); undefined',
];
let completed = 0;
process.on('exit', () => assert.equal(completed, samples.length * 2));
async function submit(source) {
  let transcript = '';
  const heard = new Promise(resolve => {
    function onData(chunk) {
      transcript += chunk;
      if (transcript.includes('Uncaught Error:')) {
        output.off('data', onData);
        setImmediate(resolve);
      }
    }
    output.on('data', onData);
  });
  session.write(source + '\n');
  await heard;
  assert.ok(transcript.includes(session.lastError.stack));
  completed++;
  return transcript;
}
async function main() {
  for (const source of samples) console.log(JSON.stringify(await submit(source)));
  let frames;
  Error.prepareStackTrace = (error, sites) => {
    frames = sites.map(s => [s.getFunctionName(), s.getMethodName(), s.getTypeName(), s.getFileName()]);
    return 'Error: ' + error.message;
  };
  const names = [['direct'], [], ['named'], ['nested'], [], [], [null]];
  for (const [index, source] of samples.entries()) {
    frames = undefined;
    await submit(source);
    assert.ok(Array.isArray(frames));
    assert.deepEqual(frames.map(frame => frame[0]), names[index]);
    console.log(JSON.stringify(frames));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => { Error.prepareStackTrace = previous; session.close(); });
