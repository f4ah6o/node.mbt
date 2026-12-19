'use strict';
// Legacy URL behavior is tested separately from the WHATWG constructor.
process.noDeprecation = true;
const url = require('node:url');
const print = (...args) => console.log(JSON.stringify(args));
for (const text of [
  '', '/a?b=c&b=d', '/hello world?query=a b#f', '/foo/../raw', '?a=x+y', '#x',
  '//example.test:8080/a', 'http://u:p@foo.test:80/a/b?x=#f',
  'https://例え.テスト/a b?x=1&x=2', 'http://[::1]:8090?q=', 'file:///tmp/a%20b',
  'mailto:user@example.test', 'foo:bar?hi#abc', 'data:text/plain,value', 'path\\slash'
]) {
  for (const flag of [true, false]) {
    const parsed = url.parse(text, flag, flag);
    print(parsed instanceof url.Url, parsed, url.format(parsed));
  }
}
for (const input of [
  { protocol: 'http', hostname: 'foo', port: 3000, pathname: 'abc#?', query: { a: 'a b' } },
  { protocol: 'http:', host: 'foo', auth: 'u:p:s', query: { x: 2 }, hash: 'hi' },
  { slashes: true, hostname: '::1', port: 80 },
  { pathname: 'test', search: 'q=x#y', hash: 'a b#x' }
]) print(url.format(input));
for (const to of ['child', '../other?q=1', '/x', '//other.test/path', '?x=1', '#f', '', 'https://new.test/']) {
  const base = 'http://example.test/a/b?c#old';
  print(url.resolve(base, to), url.resolveObject(base, to).href);
}

for (const [from, to] of [
  ['http://example.test/docs/a', 'https:/other.test/q'],
  ['mailto:user@example.test', 'another@example.test#section'],
  ['foo:alpha/beta', '../gamma'], ['foo:alpha', '.'],
  ['https://user@example.test', 'https://example.test/path']
]) print(url.resolveObject(from, to));
