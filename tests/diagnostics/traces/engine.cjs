'use strict';
const { performance, timerify } = require('node:perf_hooks');
performance.mark('start', { detail: { payload: 'private-fixture' } });
timerify(function task() { return 11; })();
performance.measure('elapsed', 'start');
global.gc();
setTimeout(() => console.log('finished'), 15);
