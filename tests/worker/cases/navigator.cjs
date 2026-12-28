'use strict';

const assert = require('node:assert/strict');
const os = require('node:os');
const { Worker, isMainThread, parentPort, locks } = require('node:worker_threads');

assert.throws(() => require('internal/navigator'), { code: 'MODULE_NOT_FOUND' });
assert.throws(() => new Navigator(), { code: 'ERR_ILLEGAL_CONSTRUCTOR' });
assert.equal(Navigator.length, 0);
assert.equal(Object.prototype.toString.call(navigator), '[object Object]');
assert.equal(Object.getOwnPropertyDescriptor(globalThis, 'navigator').get.name, 'get navigator');
for (const key of ['hardwareConcurrency', 'locks', 'language', 'languages', 'userAgent', 'platform']) {
  const { get, set, enumerable } = Object.getOwnPropertyDescriptor(Navigator.prototype, key);
  assert.equal(enumerable, true);
  assert.equal(set, undefined);
  for (const receiver of [Navigator.prototype, {}, Object.create(Navigator.prototype),
                           new Proxy(navigator, {}), null]) {
    assert.throws(() => Reflect.apply(get, receiver, []), TypeError);
  }
}

const cpuCount = os.availableParallelism();
const locale = Intl.DateTimeFormat().resolvedOptions().locale;
const saved = [os.availableParallelism, os.type, os.machine, Intl.DateTimeFormat];
const replaced = () => { throw new Error('unexpected public hook'); };
try {
  os.availableParallelism = os.type = os.machine = Intl.DateTimeFormat = replaced;
  assert.equal(navigator.hardwareConcurrency, cpuCount);
  assert.equal(navigator.language, locale);
  assert.equal(navigator.userAgent, 'Node.js/' + process.versions.node.split('.')[0]);
  assert.equal(navigator.platform, 'Linux x86_64');
  assert.equal(navigator.locks, locks);
} finally {
  [os.availableParallelism, os.type, os.machine, Intl.DateTimeFormat] = saved;
}

const locales = navigator.languages;
assert.ok(Object.isFrozen(locales));
assert.deepEqual(locales, [locale]);
Object.defineProperty(navigator, 'language', { value: 'synthetic', configurable: true });
assert.equal(navigator.languages, locales);
assert.equal(locales[0], locale);
delete navigator.language;
if (isMainThread) {
  const worker = new Worker(__filename);
  let observed;
  worker.on('message', message => { observed = message; });
  worker.on('exit', code => {
    assert.equal(code, 0);
    assert.equal(observed, locale);
    console.log('navigator', observed);
  });
} else {
  parentPort.postMessage(navigator.language);
}
