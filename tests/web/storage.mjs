import { MessageChannel, Worker } from 'node:worker_threads';
import { once } from 'node:events';
const s = sessionStorage;
const json = (...args) => console.log(JSON.stringify(args));
json(typeof Storage, s === sessionStorage, s instanceof Storage, Object.prototype.toString.call(s),
  Object.keys(globalThis).includes('sessionStorage'), Object.keys(globalThis).includes('localStorage'));
json(...Object.keys(Storage.prototype));
json(s.length, s.key(-1), s.getItem('missing'), s.missing === undefined);
s.z = 20;
s.setItem('aa', false);
s['11'] = 'long';
s['2'] = 'short';
s['☃'] = '雪';
s['🕙'] = '午後';
s.setItem('length', 'visible by name');
s.setItem('constructor', 'constructor value');
s.setItem('setItem', 'method');
s.setItem('a', null);
s.__proto__ = 'data';
s['\0'] = 'embedded\0NUL';
s.setItem('surrogate', '\ud800');
json(s.length, s.z, typeof s.z, s.getItem('a'), s.getItem('length'), s.getItem('constructor'),
  s.getItem('setItem'), s.getItem('__proto__'), s.constructor === Storage, Object.hasOwn(s, 'setItem'));
json(Object.keys(s), Reflect.ownKeys(s), Array.from({ length: s.length }, (_, index) => s.key(index)));
json(s.key(2 ** 32), s.key(s.length), s['\0'], s.surrogate.charCodeAt(0));
const token = Symbol('local');
s[token] = 5;
Object.defineProperty(s, 'property', { value: 42 });
json(s[token], typeof s[token], 'property' in s, 'missing' in s,
  Object.getOwnPropertyDescriptor(s, 'property'), Object.getOwnPropertySymbols(s).length);
delete s.property;
s.removeItem('z');
s.removeItem('z');
json('z' in s, s.getItem('z'), s.length);
for (const fn of [() => new Storage(), () => s.getItem(), () => s.key(), () => s.setItem('x'),
  () => s.removeItem(), () => s.getItem(Symbol()), () => s.setItem('x', Symbol()),
  () => Storage.prototype.clear.call({})]) {
  try { fn(); } catch (error) { json(error.name, error.code, error.message); }
}
s.clear();
json(s.length, s[token]);
s.fixed = 'v'.repeat(5 * 1024 * 1024 - 'fixed'.length);
try { s.fixed += '!'; }
catch (error) { json(error.name, error.message, error.code, error.quota, error.requested,
  error instanceof QuotaExceededError, error instanceof DOMException); }
json(s.fixed.length, s.length);
s.fixed = 'small';
s.next = 'writable again';
json(s.length, s.next);

const error = new QuotaExceededError('limited', { quota: 5, requested: 7 });
const clone = structuredClone(error);
json(clone !== error, clone instanceof QuotaExceededError, clone.name, clone.code, clone.quota,
  clone.requested, clone.message, clone.stack === error.stack);
const { port1, port2 } = new MessageChannel();
port1.postMessage(error);
const [received] = await once(port2, 'message');
json(received instanceof QuotaExceededError, received.name, received.code, received.quota, received.requested);
port1.close();
port2.close();

const worker = new Worker(`
  const { parentPort } = require('node:worker_threads');
  const previous = sessionStorage.getItem('fixed');
  sessionStorage.fixed = 'worker';
  parentPort.postMessage([previous, sessionStorage.fixed]);
`, { eval: true });
const exited = once(worker, 'exit');
const [message] = await once(worker, 'message');
json(message, s.fixed, await exited);
