'use strict';
const { getCallSites } = require('node:util');
module.exports = function generated() {
  const mapped = getCallSites(1, { sourceMap: true })[0];
  const raw = getCallSites(1, { sourceMap: false })[0];
  const error = new Error('mapped');
  return { mapped, raw, stack: error.stack.split('\n')[1] };
};
//# sourceMappingURL=mapped.cjs.map
