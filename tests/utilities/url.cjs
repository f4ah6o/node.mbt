'use strict';
const mod = require('node:url');
const print = (...args) => console.log(JSON.stringify(args));
print(mod.URL === URL, mod.URLSearchParams === URLSearchParams);
print(require('node:util').isDeepStrictEqual(new URL('https://x'), new URL('https://y')));
for (const [input, base] of [
  ['HTTP://User:pass%20word@EXAMPLE.ORG:80/a/b/../c d?x=1#h'],
  ['https://tést.test:443/a,b/💙?foo=%&x=1#s'],
  ['https://例え.テスト/こんにちは/?k=テスト'],
  ['http://[::ffff:192.0.2.1]:8080/'], ['http://127.1'], ['http://0x7f.0.0.1/'],
  ['?q=1', 'http://localhost:8042/a?previous=ok#p'], ['#new', 'http://x/a?x=1'],
  ['../c/./d/%2e%2E/a', 'https://user:p@example.test/folder/b'],
  ['//another.test:22/b', 'https://example.test/path'], ['http:foo', 'http://example.org/a/b'],
  ['file:///tmp/a%20b'], ['file://localhost/tmp/'], ['file:C:\\dir\\test.txt'],
  ['file://host/share/a'], ['/a', 'file:///C:/x/a'], ['../b.js', 'file:///tmp/a/file.mjs'],
  ['ws://[2001:db8:0:0:0:0:1:2]:80/a'], ['ftp://example.com:21'],
  ['mailto:user@example.org'], ['blob:https://example.org/id'], ['data:text/plain,value'],
  ['ssh://User@EXAMPLE.test:22'], ['foo:/path/../child'], ['http://x?#'],
  ['not absolute'], ['http://x:90000'], ['http://bad host'], ['http://[:::]'],
  ['http://256.0.0.1'], ['http://0xffffffff1'], ['http://g\u2060oogle.test'],
  ['file://%C2%AD/p'], ['http://%ef%b7%90zyx.com'],  ['https://x', 'no-base']
]) {
  try {
    const u = new URL(input, base);
    print(u.href, u.protocol, u.username, u.password, u.host, u.hostname, u.port, u.pathname,
      u.search, u.hash, u.origin, URL.canParse(input, base), URL.parse(input, base).toJSON());
  } catch (e) { print(e.code, URL.canParse(input, base), URL.parse(input, base)); }
}
const u = new URL('http://example.org:3000/path?x#y');
for (const [name, value] of [
  ['username', 'hello world'], ['password', 'a:b'], ['host', 'TEST.foo:8080'], ['hostname', 'bücher.example'],
  ['port', '443'], ['protocol', 'https:'], ['pathname', 'a b/../c?#'], ['search', '?a=1 2#x'],
  ['hash', '#x y'], ['port', '90000'], ['host', 'localhost'], ['href', 'http://[::1]:8080/foo']
]) {
  u[name] = value;
  print(u.href);
}
for (const d of ['faß.example', '例え.テスト', 'xn--bcher-kva.example', '[::1]', '0x7f.1', 'a b', 'x%2Ey']) {
  print(mod.domainToASCII(d), mod.domainToUnicode(d));
}
print(mod.format(new URL('https://u:p@xn--bcher-kva.example:3000/path?q=1#f'),
  { auth: false, fragment: false, search: false, unicode: true }));
print(mod.urlToHttpOptions(new URL('https://u:pa%3Ass@[::1]:8000/path?x=1#f')));
