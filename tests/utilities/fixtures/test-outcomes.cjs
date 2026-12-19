'use strict';
const test = require('node:test');
function failure() {
  throw Object.assign(new TypeError('sample'), { code: 'ERR_SAMPLE' });
}

for (const [name, expectFailure] of Object.entries({
  reason: 'known issue',
  regexp: /sample/,
  constructor: TypeError,
  predicate: error => error.code === 'ERR_SAMPLE',
  fields: { code: 'ERR_SAMPLE' },
  labelled: { label: 'known', match: /sample/ },
  mismatch: /unrelated/,
  wrongType: SyntaxError,
  wrongField: { code: 'ERR_OTHER' }
})) {
  test(name, { expectFailure }, failure);
}
test('unexpected pass', { expectFailure: true }, () => {});
test('skip and todo', { skip: 'later', todo: 'fixture' }, failure);
test.todo('expected work', failure);
test('inherited', { expectFailure: true }, async t => {
  await t.test('child', failure);
  await t.test('sibling', () => {});
});
test.suite('nested', { expectFailure: true }, () => test('subtest', failure));
test('delayed', t => {
  t.plan(1, { wait: true });
  setImmediate(() => t.assert.ok(true));
});
test('missing', t => t.plan(1));
test('zero as option', { plan: 0 }, t => t.assert.ok(true));
test('extra', t => {
  t.plan(0);
  t.assert.ok(true);
});
