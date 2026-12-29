'use strict';
const assert = require('node:assert/strict');
const { SourceTextModule, SyntheticModule } = require('node:vm');

async function phases() {
  const requests = new SourceTextModule([
    'import source from "mod";',
    'import source X from "mod";',
    'import source Y from "mod";',
    'import "mod" with { flavor: "a", extra: "b" };',
    'export * from "mod" with { extra: "b", flavor: "a" };',
  ].join('\n'));
  assert.deepEqual(requests.dependencySpecifiers, ['mod', 'mod', 'mod']);
  assert.equal(requests.moduleRequests, requests.moduleRequests);
  assert(Object.isFrozen(requests.moduleRequests));
  for (const request of requests.moduleRequests) {
    assert(Object.isFrozen(request));
    assert(Object.isFrozen(request.attributes));
    assert.equal(Object.getPrototypeOf(request), null);
    assert.equal(Object.getPrototypeOf(request.attributes), null);
  }
  const plain = new SyntheticModule(['default'], () => {}, {identifier:'fixture:plain'});
  const alternate = new SyntheticModule([], () => {});
  assert.throws(() => requests.linkRequests([plain, alternate, alternate]), {code:'ERR_MODULE_LINK_MISMATCH'});
  requests.linkRequests([plain, plain, alternate]);
  assert.throws(() => requests.instantiate(), {code:'ERR_SOURCE_PHASE_NOT_DEFINED'});
  const dynamic = new SourceTextModule('await import.source("mod")', {
    importModuleDynamically(specifier, parent, attributes, phase) {
      assert.equal(parent, dynamic);
      assert.equal(phase, 'source');
      assert.equal(specifier, 'mod');
      return plain;
    },
  });
  await dynamic.link(() => {});
  await assert.rejects(dynamic.evaluate(), {code:'ERR_SOURCE_PHASE_NOT_DEFINED'});
  console.log(JSON.stringify([requests.moduleRequests, dynamic.status, dynamic.error.message]));
}
phases().catch(error => { console.error(error); process.exitCode = 1; });
