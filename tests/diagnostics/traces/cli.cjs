'use strict';
const { createTracing, getEnabledCategories } = require('node:trace_events');
const dynamic = createTracing({ categories: ['alpha', 'node.console'] });
console.log('initial', getEnabledCategories());
dynamic.enable();
console.log('enabled', getEnabledCategories());
dynamic.disable();
console.log('after', getEnabledCategories());
