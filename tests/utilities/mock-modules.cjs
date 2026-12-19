'use strict';
const { test, mock } = require('node:test');
const { pathToFileURL } = require('node:url');
const { strict: assert } = require('node:assert');

test('input validation', () => {
  const target = './fixtures/mock-target.cjs';
  assert.throws(() => mock.module(10), { code: 'ERR_INVALID_ARG_TYPE' });
  for (const option of [null, { cache: 0 }, { exports: [] }, { namedExports: 5 }]) {
    assert.throws(() => mock.module(target, option), { code: 'ERR_INVALID_ARG_TYPE' });
  }
  assert.throws(() => mock.module(target, { exports: {}, defaultExport: 5 }), {
    code: 'ERR_INVALID_ARG_VALUE'
  });
});

test('cached CommonJS and restore', t => {
  const target = './fixtures/mock-target.cjs';
  const original = require(target);
  const context = t.mock.module(target, { exports: { value: 42 }, cache: true });
  assert.equal(context.constructor.name, 'MockModuleContext');
  assert.equal(require(target).value, 42);
  assert.equal(require(target), require(target));
  assert.throws(() => t.mock.module(target), { code: 'ERR_INVALID_STATE' });
  context.restore();
  context.restore();
  assert.equal(require(target), original);
});

test('per-load getter', async t => {
  const target = pathToFileURL(require.resolve('./fixtures/mock-target.mjs'));
  const original = await import(target);
  let count = 0;
  const context = t.mock.module(target, { exports: { get default() { return ++count; } } });
  assert.equal((await import(target)).default, 1);
  assert.equal((await import(target)).default, 2);
  assert.equal(require('./fixtures/mock-target.mjs'), 3);
  context.restore();
  assert.equal(await import(target), original);
});

test('built-in alias and test-scoped cleanup', async t => {
  const original = require('node:readline');
  await t.test('mock', async child => {
    const marker = () => 'mock';
    child.mock.module('readline', { namedExports: { marker } });
    assert.equal(require('node:readline').marker, marker);
    assert.equal((await import('node:readline')).marker, marker);
    assert.notEqual(require('node:readline'), require('readline'));
  });
  assert.equal(require('readline'), original);
});
