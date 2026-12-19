'use strict';
const { test } = require('node:test');
try {
  test.only('focused', () => console.log('unexpected focused test'));
} catch (error) {
  console.log(error.code, error.failureType, error.message);
}
test('ordinary', t => {
  try {
    t.runOnly(true);
  } catch (error) {
    console.log(error.code, error.failureType, error.message);
  }
});
