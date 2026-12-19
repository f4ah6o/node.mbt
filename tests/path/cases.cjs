'use strict';

// Passing a path selects the generated library for a separate JS-only probe.
// With no argument the entry point necessarily uses the target's own builtins.
const builtin = process.argv[2] === undefined;
const path = builtin ? require('node:path') : require(process.argv[2]);
const observations = [];

function record(namespace, operation, args) {
  let value;
  try {
    value = { result: path[namespace][operation](...args) };
  } catch (e) {
    value = { error: [e.name, e.code, e.message] };
  }
  observations.push([namespace, operation, args, value]);
}

observations.push(['identity', path === path.posix, path.win32 !== path.posix,
  path.win32.posix === path.posix, path.posix.win32 === path.win32,
  path.win32._makeLong === path.win32.toNamespacedPath]);
if (builtin) {
  observations.push(['builtin', path === require('path'),
    path.win32 === require('node:path/win32'), path.posix === require('path/posix')]);
}

const names = [
  '', '.', '..', '...', '/', '///', './', 'foo//bar/../file.', 'a//b//c///',
  '/..', '//foo', '/.gitignore', 'a/.x.y', '../a/./b/', '/../../a', 'α/家/😀.é',
  'C:', 'C:foo', 'C:\\', 'd:../temp/x', 'c:/folder\\x/..\\file.tar.gz',
  '\\root\\file', '\\\\server\\share', '//server/share/dir/file',
  '\\\\?\\C:\\foo', '\\\\.\\PhysicalDrive0', 'a/../C:/x', 'file:stream',
  'NUL:', 'LPT3:', 'com¹:item', 'dir\\name./', '\\\\server\\share\\..\\x',
];
const pairs = [
  ['', '.'], ['x', ''], ['foo', 'bar'], ['/a/b', '/a'], ['/', '/x'],
  ['/x', '/'], ['C:/a/b', 'c:\\A\\D'], ['C:/foo', 'D:/bar'],
  ['/a', '/abc'], ['/ab', '/abc'], ['//s', '//serv/share'], ['/a', '//a/one'],
  ['//a/share', '//a/other/x'], ['//a/share', '//b/other/x'],
  ['//a/x', '//a/x/y/z'], ['C:\\İ\\a', 'c:\\i̇\\b\\test'],
];
const patterns = [
  ['a/b.js', '**/*.js'], ['a/b.js', '*.js'], ['foo/bar', 'foo/**'],
  ['foo', 'foo/**'], ['foo/bar1', 'foo/bar[0-9]'], ['foo/b', 'foo/[!xy]'],
  ['foo/.env', 'foo/*'], ['a.js', '*.{js,ts}'], ['a.js', '?.js'],
  ['a\\b\\c.ts', 'a\\**\\*.ts'], ['FOO', 'foo'], ['x/y', '*/?'],
];

for (const ns of ['posix', 'win32']) {
  observations.push([ns, 'separators', path[ns].sep, path[ns].delimiter]);
  for (const name of names) {
    for (const op of ['normalize', 'isAbsolute', 'toNamespacedPath', 'parse',
      'dirname', 'basename', 'extname', 'resolve']) record(ns, op, [name]);
    record(ns, 'format', [path[ns].parse(name)]);
  }
  for (const pair of pairs) {
    for (const op of ['relative', 'join', 'resolve']) record(ns, op, pair);
  }
  for (const args of [[], ['//host', 'share', 'folder'], ['a', '', '/b'],
    ['C:/foo', 'D:/x', 'c:../y'], [null, 'C:/valid'], [null, '/valid']]) {
    record(ns, 'resolve', args);
  }
  for (const args of [[], ['', 'foo', 'bar', ''], ['/', '/server', 'share'],
    ['//server', 'share', '..', 'data'], ['foo', '..', 'bar/']]) {
    record(ns, 'join', args);
  }
  for (const args of [['/dir/file.txt', '.txt'], ['/dir/foo', 'foo'],
    ['👋.😀', '.😀'], ['file', 'file'], ['/x/', 'longx'], ['C:xx', 'xx']]) {
    record(ns, 'basename', args);
  }
  for (const obj of [{}, { name: 'a', ext: 'jpg' }, { root: '/', name: 'f' },
    { dir: 'a', base: 'b' }, { root: 'C:\\', name: 'c', ext: '.mjs' }]) {
    record(ns, 'format', [obj]);
  }
  for (const args of patterns) record(ns, 'matchesGlob', args);
  for (const v of [undefined, null, 2, false, {}, []]) {
    for (const op of ['normalize', 'join', 'resolve', 'dirname', 'basename',
      'extname', 'isAbsolute', 'parse', 'toNamespacedPath', 'format']) {
      record(ns, op, [v]);
    }
    record(ns, 'relative', ['a', v]);
    record(ns, 'basename', ['a', v]);
  }
}
console.log(JSON.stringify(observations));
