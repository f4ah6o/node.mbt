'use strict';
// Both engines run this legacy API test with deprecation diagnostics disabled.
process.noDeprecation = true;
const q = require('node:querystring');
const p = require('node:punycode');
const print = (...args) => console.log(JSON.stringify(args));
for (const input of ['a=1&a=2&empty&plus=a+b&blank=', '__proto__=x&constructor=y',
  '&&a&&b&=test&x=v=1', 'encoded=%E6%97%A5%E6%9C%AC&x=%F0%9F%98%84',
  'x=%FF&z=%2G&y=🍰', '', 'has+punctuation=%2F%2B%3D%21']) {
  const obj = q.parse(input);
  print(Object.getPrototypeOf(obj) === null, obj, q.stringify(obj), q.decode(input, '&', '=', { maxKeys: 2 }));
}
print(q.parse('a=>1;;b=>two;;a=>3', ';;', '=>'));
print(q.parse('a+b=c+d&other', '&', '=', { decodeURIComponent: str => '[' + str + ']' }));
print(q.stringify({ bool: true, n: 2, nil: null, zero: 0, arr: [1, 'x y'], none: [], big: 12n }));
print(q.escape(" !'()~*%#🎁"), q.unescape('a+b%20c'), q.unescapeBuffer('%FF+%00', true).toString('hex'));
for (const input of ['例え.テスト', '☃.org', 'bücher.example', 'user@tést.example', '🍕.test']) {
  print(p.toASCII(input), p.toUnicode(p.toASCII(input)), p.decode(p.encode(input)));
}
