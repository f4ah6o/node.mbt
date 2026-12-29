'use strict';
const assert = require('node:assert/strict');
const { run } = require('node:test');
const { convertStringToRegExp } = require('internal/test_runner/utils');
for (const text of ['green', '/red/gi', '/name/3', '/blue/FLAG', '[]]']) {
  console.log(String(convertStringToRegExp(text, 'pattern')));
}
for (const text of ['/a/gg', '/b/uv', '/d/qq', '(', '[', '+', '/a)/', '/[z-a]/gi', 'a{3,2}', '\\']) {
  for (const action of [
    () => convertStringToRegExp(text, 'pattern'),
    () => run({ files: [], testNamePatterns: ['ok', text] }),
    () => run({ files: [], testSkipPatterns: text }),
  ]) {
    assert.throws(action, e => {
      console.log(e.name, e.code, e.message);
      return e instanceof TypeError && e.code === 'ERR_INVALID_ARG_VALUE';
    });
  }
}
