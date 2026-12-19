'use strict';
const { styleText, stripVTControlCharacters, inspect } = require('node:util');
const print = (...args) => console.log(JSON.stringify(args));
const style = (format, text = '色') => styleText(format, text, { validateStream: false });
for (const format of [
  'none', ['none', 'red'], 'gray', 'grey', 'faint', 'crossedOut', 'conceal', 'doubleUnderline',
  ['bold', 'blue', 'bgBlackBright'], '#aBc', '#08faE0', ['bold', '#f00', 'underline'],
  '#0123', '#xyz', 'unknown', Symbol(), 42, null
]) {
  try {
    const value = style(format);
    print(value, stripVTControlCharacters(value));
  } catch (e) { print(e.name, e.code); }
}
for (const [outer, inner] of [
  ['blue', 'green'], ['dim', 'bold'], ['#00f', '#fc0'], ['red', ['bgGreen', 'blue']],
  [['underline', 'gray'], ['yellow', 'doubleunderline']]
]) {
  const content = style(inner);
  print(style(outer, content + ' ' + content));
}
for (const options of [{}, null, { stream: {} }, { validateStream: 'bad' },
                       { stream: {}, validateStream: false }]) {
  try { print(styleText('green', 'text', options)); }
  catch (e) { print(e.name, e.code); }
}
print(Object.keys(inspect.colors), inspect.colors.faint === inspect.colors.dim);
print(stripVTControlCharacters('\x1b]8;;https://example.test/\x07text\x1b]8;;\x07'));
