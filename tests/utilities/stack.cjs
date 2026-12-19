'use strict';
const print = (...args) => console.log(JSON.stringify(args));
function capture(skip) {
  const target = { name: 'CustomError', message: 'old message' };
  Error.captureStackTrace(target, skip);
  return target;
}
function inside() {
  const originalLimit = Error.stackTraceLimit;
  const originalHook = Error.prepareStackTrace;
  try {
    Error.stackTraceLimit = 2;
    const obj = capture();
    const skipped = capture(capture);
    const unused = capture(function missing() {});
    const desc = Object.getOwnPropertyDescriptor(obj, 'stack');
    print(desc.configurable, desc.enumerable, typeof desc.get, typeof desc.set);
    let calls = 0;
    Error.prepareStackTrace = (error, sites) => {
      calls++;
      return { error, sites };
    };
    const { error, sites } = obj.stack;
    const first = sites[0];
    print(error === obj, sites === obj.stack.sites, calls, sites.length);
    print(first.getFunctionName(), first.getFileName().endsWith('stack.cjs'),
      first.getScriptNameOrSourceURL() === first.getFileName(),
      first.getLineNumber() > 0, first.getColumnNumber() > 0,
      first.isEval(), first.isNative(), first.getThis() === undefined,
      first.toString().includes('capture'), skipped.stack.sites[0].getFunctionName(),
      unused.stack.sites.length);
    obj.stack = 123;
    print(obj.stack, calls);
  } finally {
    Error.stackTraceLimit = originalLimit;
    Error.prepareStackTrace = originalHook;
  }
}
inside();
const changed = capture();
changed.message = 'new message';
print(changed.stack.split('\n')[0], changed.stack.includes('at capture'));
for (const invalid of [null, undefined, 'not an object', 1, Object.freeze({})]) {
  try { Error.captureStackTrace(invalid); }
  catch (e) { print(e.name); }
}

function constructorStacks() {
  const originalLimit = Error.stackTraceLimit;
  const originalHook = Error.prepareStackTrace;
  try {
    Error.stackTraceLimit = 1;
    let count = 0;
    const error = new TypeError('first');
    Error.prepareStackTrace = (e, sites) => {
      count++;
      return [e.message, e instanceof TypeError, sites.length, sites[0].getFunctionName(),
        sites[0].getFileName().endsWith('stack.cjs')];
    };
    error.message = 'changed';
    print(count, error.stack, error.stack, count);
    const manual = new Error('manual');
    manual.stack = 'stored';
    print(manual.stack, count);
    Error.prepareStackTrace = undefined;
    Error.stackTraceLimit = 0;
    print(new Error('no frames').stack, new RangeError('range').stack);
    Error.stackTraceLimit = undefined;
    print(typeof new Error('disabled').stack, typeof capture().stack);
    Error.stackTraceLimit = 4;
    const absent = function sameName() {};
    const active = function sameName() { return capture(absent); };
    print(active().stack.split('\n').length);
    const nested = new Error('recursive');
    Error.prepareStackTrace = e => 'prepared:' + new TypeError(e.message).stack.split('\n')[0];
    print(nested.stack);
  } finally {
    Error.prepareStackTrace = originalHook;
    Error.stackTraceLimit = originalLimit;
  }
}
constructorStacks();

class Private {
  #value;
  read() { return this.#value; }
  write(value) { this.#value = value; }
}
for (const method of ['read', 'write']) {
  try { Private.prototype[method].call({}); }
  catch (error) { print(error.name, error.message); }
}
