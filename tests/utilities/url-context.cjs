'use strict';
const { inspect } = require('node:util');
class Child extends URL {}
const options = { breakLength: Infinity, showHidden: true, getters: true };
for (const address of [
  'http://example.org/', 'https://u:p@host.example:0/?#', 'https://u@example.org:82/path?',
  'file:///C:/tmp/file.txt', 'ws://[::1]:9010/x', 'wss://example.org/path#item',
  'data:,z', 'foo:/.//path', 'mailto:a@b.example?x=2', 'foo://example.org/path', 'ftp://host/',
]) {
  const url = new URL(address);
  console.log(inspect(url, options));
}
const nested = new Child('https://example.org/a?x=1');
console.log(inspect(nested, { depth: 0 }));
console.log(inspect({ nested }, { depth: 0 }));
nested.searchParams.set('long', 'a + b');
nested.hash = 'xyz';
console.log(inspect(nested, options));
console.log(Object.keys(URL), Object.keys(URL.prototype));
for (const name of ['href', 'search', 'origin', 'host', 'pathname', 'searchParams', 'toString']) {
  const d = Object.getOwnPropertyDescriptor(URL.prototype, name);
  for (const method of [d.get, d.set, d.value]) {
    if (!method) continue;
    try { Reflect.apply(method, {}, ['https://example.org']); }
    catch (e) { console.log(name, e.name, e.message, e.code); }
  }
}
