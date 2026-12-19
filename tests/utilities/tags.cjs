'use strict';
const { describe, it, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const names = ['SQL', 'Local', 'sql'];
const read = t => console.log(t.name, Object.isFrozen(t.tags), JSON.stringify(t.tags));
for (const tags of ['one', [1], [''], ['a b'], ['a*b'], ['NOT'], ['ok', 'x|y']]) {
  assert.throws(() => test('invalid', { tags }), error => {
    console.log(error.name, error.code, error.message);
    return error instanceof TypeError;
  });
}
for (const expression of [3, '', 'x &&', 'not', '(a', '()', 'X & y', 'a b']) {
  assert.throws(() => test.run({ testTagFilters: expression, files: [] }), error => {
    console.log(error.name, error.code, error.message);
    return error instanceof TypeError;
  });
}
describe('outer', { tags: names }, function() {
  beforeEach(read, { tags: ['ignored'] });
  afterEach(read);
  it('empty', { tags: [] }, read);
  it('inherited', read);
  describe('inner', { tags: ['SQL', 'fAst'] }, () => {
    it('child', { tags: ['İ', '☀'] }, read);
  });
});
names[0] = 'modified';
test('plain', async t => {
  read(t);
  await t.test('first', { tags: ['API'] }, async child => {
    read(child);
    await child.test('second', { tags: ['api', 'UTF-8'] }, read);
  });
});
