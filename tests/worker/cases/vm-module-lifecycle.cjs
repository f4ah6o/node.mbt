'use strict';
const assert = require('node:assert/strict');
const { SourceTextModule, SyntheticModule, createContext } = require('node:vm');

async function check() {
  const statuses = [];
  const missing = new SourceTextModule('import "dep"');
  const error = new TypeError('no fixture');
  await assert.rejects(missing.link(async () => { throw error; }), e => e === error);
  assert.equal(missing.error, error);
  statuses.push(missing.status);
  const wrong = new SourceTextModule('import "dep"');
  const foreign = new SyntheticModule([], () => {}, { context:createContext({}) });
  assert.throws(() => wrong.linkRequests([foreign]), {code:'ERR_VM_MODULE_DIFFERENT_CONTEXT'});
  const broken = new SyntheticModule([], () => { throw error; });
  await assert.rejects(broken.evaluate(), e => e === error);
  assert.equal(broken.error, error);
  statuses.push(broken.status);
  const src = 'export const value = 35;';
  const mod = new SourceTextModule(src);
  const data = mod.createCachedData();
  assert(Buffer.isBuffer(data));
  const clone = new SourceTextModule(src, { cachedData:data });
  assert.throws(() => new SourceTextModule('export const unrelated = "other";', { cachedData:data }),
                {code:'ERR_VM_MODULE_CACHED_DATA_REJECTED'});
  clone.linkRequests([]);
  clone.instantiate();
  statuses.push(clone.status);
  await clone.evaluate();
  assert.equal(clone.namespace.value, 35);
  assert.throws(() => clone.createCachedData(), {code:'ERR_VM_MODULE_CANNOT_CREATE_CACHED_DATA'});
  const slow = new SourceTextModule('while (true) {}');
  const parent = new SourceTextModule('import "slow"');
  await parent.link(() => slow);
  await assert.rejects(parent.evaluate({ timeout:25 }), {code:'ERR_SCRIPT_EXECUTION_TIMEOUT'});
  assert.equal(parent.error, null);
  assert.equal(slow.error, null);
  statuses.push(parent.status, slow.status);
  await mod.link(() => {});
  await mod.evaluate();
  statuses.push(mod.status);
  console.log(JSON.stringify([statuses, mod.namespace.value]));
}
check().catch(error => { console.error(error); process.exitCode = 1; });
