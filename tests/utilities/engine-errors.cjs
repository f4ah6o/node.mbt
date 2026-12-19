'use strict';
const inspect = require('node:util').inspect;
const show = record => console.log(JSON.stringify(record));
const parse = () => eval('@');
const missing = () => noSuchBinding;
const readNull = () => null.prop;
function assign() {
  const v = Object.freeze({ answer: 42 });
  v.answer = 0;
}
function capture(action) {
  try { action(); }
  catch (error) { return error; }
  throw Error('expected exception');
}
Error.stackTraceLimit = 2;
for (const action of [parse, missing, readNull, assign]) {
  const error = capture(action);
  const descriptor = Object.getOwnPropertyDescriptor(error, 'stack');
  show([error.name, error.message, typeof descriptor.get, typeof descriptor.set,
    descriptor.configurable, descriptor.enumerable, error.stack.split('\n').length,
    error.stack.split('\n')[0], inspect(error).split('\n')[0]]);
}
for (const action of [parse, missing]) {
  const error = capture(action);
  let calls = 0;
  Error.prepareStackTrace = (receiver, frames) => {
    calls++;
    return [receiver === error, frames.map(frame => [
      frame.getFunctionName(), frame.getFileName() === __filename, frame.getLineNumber(),
      frame.getColumnNumber(), frame.isNative(), frame.isEval()
    ])];
  };
  show([calls, error.stack, error.stack, calls]);
  error.stack = 'custom';
  show([error.stack, calls]);
  delete Error.prepareStackTrace;
}
Error.stackTraceLimit = 0;
show(capture(parse).stack);
Error.stackTraceLimit = undefined;
show([capture(missing).stack, capture(parse).stack]);
