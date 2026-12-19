'use strict';
const { pathToFileURL, fileURLToPath, fileURLToPathBuffer } = require('node:url');
const print = (...args) => console.log(JSON.stringify(args));
for (const input of [
  '/tmp/a b#?💡%/', '/tmp/foo/../bar', '/tmp/日本語/hello.mjs', '/tmp/hi\nfoo',
  '/tmp/x\\y', '/tmp/%2F', '/tmp/~file[a]|b', '/tmp/y/./'
]) {
  const url = pathToFileURL(input);
  print(url.href, fileURLToPath(url), fileURLToPath(url.href),
    fileURLToPathBuffer(url).toString('hex'));
}
for (const input of ['C:\\dir\\hello world.txt', 'D:/a/b/../c/', '\\\\server\\share\\file']) {
  const url = pathToFileURL(input, { windows: true });
  print(url.href, fileURLToPath(url, { windows: true }));
}
for (const input of [
  'file:///tmp/hello%20world?query#frag', 'file:///tmp/%FF',
  'file:///tmp/a%2Fb', 'file://server/shared/path', 'https://example.org/', 'not-a-url'
]) {
  for (const [convert, binary] of [[fileURLToPath, false], [fileURLToPathBuffer, true]]) {
    try {
      const path = convert(input);
      print(binary ? path.toString('hex') : path);
    } catch (e) { print(e.name, e.code); }
  }
}
