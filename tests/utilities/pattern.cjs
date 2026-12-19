'use strict';
const { URLPattern } = require('node:url');
const assert = require('node:assert/strict');
assert.equal(globalThis.URLPattern, URLPattern);
for (const [pattern, query] of [
  [['https://:region.example.test/release/:year(\\d{4})/:path+'], ['https://jp.example.test/release/2026/app/start']],
  [[{ pathname: '/books/:id?', search: 'lang=:lang' }], ['https://catalog.test/books?lang=ja']],
  [['/users/:name', 'https://例え.test/api/'], ['/users/太郎', 'https://例え.test/']],
  [[{ hostname: '*.example.test', pathname: '/public/*' }], [{ hostname: 'AB.EXAMPLE.TEST', pathname: '/public/a b' }]],
  [[{ pathname: '/Page/:item' }, { ignoreCase: true }], ['https://example.test/page/key']],
  [[{ protocol: 'https', pathname: '/:token' }], ['http://example.test/token']],
  [[{ pathname: '/:__proto__' }], [{ pathname: '/ok' }]]
]) {
  const compiled = new URLPattern(...pattern);
  const match = compiled.exec(...query);
  console.log(JSON.stringify([compiled.pathname, compiled.hasRegExpGroups, compiled.test(...query), match]));
}
for (const args of [['/relative'], [{ pathname: '/:id/:id' }], [{ pathname: '/:x([)' }]]) {
  assert.throws(() => new URLPattern(...args), { code: 'ERR_INVALID_URL_PATTERN' });
}
