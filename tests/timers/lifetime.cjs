'use strict';

const assert = require('node:assert/strict');
const { executionAsyncId } = require('node:async_hooks');
const { setImmediate, clearImmediate, setTimeout, clearTimeout, setInterval, clearInterval } = require('node:timers');

function snapshot(label, timer) {
  console.log(label, timer.constructor.name, timer._idleTimeout, timer._repeat, timer._destroyed,
    timer.hasRef(), typeof timer._onTimeout, typeof timer._onImmediate, timer._timerArgs);
}

async function main() {
  for (const when of ['before', 'during', 'after', 'none']) {
    let original;
    const timer = await new Promise(resolve => {
      const h = setTimeout(function onTimeout(value) {
        assert.equal(this, h);
        assert.equal(value, 'value');
        if (when === 'during') original = +this;
        if (when === 'during' || when === 'before') assert.equal(original, executionAsyncId());
        snapshot(when, this);
        resolve(this);
      }, 2.5, 'value');
      clearImmediate(h);
      if (when === 'before') {
        original = +h;
        assert.equal(h.refresh(), h);
        assert.equal(+h, original);
      }
    });
    if (when === 'after') original = +timer;
    snapshot('fired', timer);
    timer.refresh();
    const next = +timer;
    assert.notEqual(original, next);
    clearTimeout(String(next));
    snapshot('numeric', timer);
    timer[Symbol.dispose]();
    snapshot('disposed', timer);
  }

  await new Promise(resolve => {
    let count = 0;
    const timer = setInterval(function tick() {
      snapshot('interval', this);
      if (++count === 1) return;
      clearTimeout(timer);
      resolve();
    }, 1.5);
    assert.equal(timer.unref(), timer);
    assert.equal(timer.ref(), timer);
  });
  await new Promise(resolve => {
    function callback(...values) {
      snapshot('immediate', this);
      assert.deepEqual(values, [1, 2, 3]);
      resolve();
    }
    callback.apply = callback.call = null;
    const task = setImmediate(callback, 1, 2, 3);
    clearInterval(task);
  });
}
main().catch(error => { console.error(error); process.exitCode = 1; });
