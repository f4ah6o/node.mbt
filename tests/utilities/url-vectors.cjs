'use strict';
// Use the Node source tree's WPT *inputs* to compare the two implementations.
// This is a differential probe, separate from the upstream test runner.
const source = require(process.argv[2]);
const fields = ['href', 'origin', 'protocol', 'username', 'password',
  'hostname', 'host', 'port', 'pathname', 'search', 'hash'];
function emit(key, index, make) {
  let output;
  try {
    const url = make();
    output = fields.map(name => url[name]);
  } catch (error) { output = [error.name, error.code]; }
  console.log(JSON.stringify([key, index, output]));
}
if (Array.isArray(source)) {
  source.forEach((item, i) => {
    if (typeof item !== 'string') emit('new', i, () =>
      item.base === null ? new URL(item.input) : new URL(item.input, item.base));
  });
} else {
  for (const key of Object.keys(source)) {
    if (key === 'comment') continue;
    source[key].forEach((item, i) => emit(key, i, () => {
      const url = new URL(item.href);
      url[key] = item.new_value;
      return url;
    }));
  }
}
