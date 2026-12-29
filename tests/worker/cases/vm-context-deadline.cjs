'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');

// The work is bounded even if the interrupt handler fails. Termination
// must not turn into an unhandled rejection or leave the next job runnable.
const trace = [];
for (const start of ['Promise.resolve().then(burn)',
                     '(async () => { await 1; burn() })()',
                     'Promise.resolve({ then:burn })']) {
  const events = [];
  const ctx = vm.createContext({ events }, {microtaskMode:'afterEvaluate'});
  const script = new vm.Script(`
    function burn() {
      const end = Date.now() + 600;
      while (Date.now() < end) {}
      events.push('late');
    }
    ${start};
    Promise.resolve().then(() => events.push('extra'));
  `);
  assert.throws(() => script.runInContext(ctx, {timeout:45}), error => {
    assert.equal(error.code, 'ERR_SCRIPT_EXECUTION_TIMEOUT');
    trace.push([error.name, error.code]);
    return true;
  });
  vm.runInContext('events.push("again")', ctx);
  assert.deepEqual(events, ['again']);
}
setImmediate(() => console.log(JSON.stringify(trace)));
