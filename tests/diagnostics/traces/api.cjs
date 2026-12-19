'use strict';
const { inspect } = require('node:util');
const trace = require('node:trace_events');
const log = (...row) => console.log(JSON.stringify(row));
log(Object.keys(trace), trace.getEnabledCategories(), trace === require('trace_events'));
for (const options of [
  undefined, null, [], 1, {}, { categories: 'a' }, { categories: [] },
  { categories: [null] }, { categories: ['a', false] }, { categories: [''] },
]) {
  try {
    const item = trace.createTracing(options);
    log(item.constructor.name, Object.keys(item), Object.getOwnPropertyNames(Object.getPrototypeOf(item)),
        String(item), item.enabled, item.categories, inspect(item));
  } catch (error) {
    log(error.name, error.code, error.message);
  }
}
const categories = ['node.fs', 'custom', 'custom', 'X', 'a,b'];
const first = trace.createTracing({ categories });
categories.push('appended');
const other = trace.createTracing({ categories: ['custom', 'node.fs', 'node.console'] });
for (const item of [first, other, first]) {
  log(item.enable(), item.enabled, item.categories, trace.getEnabledCategories(), inspect(item));
}
for (const item of [first, first, other]) {
  log(item.disable(), item.enabled, item.categories, trace.getEnabledCategories());
}
