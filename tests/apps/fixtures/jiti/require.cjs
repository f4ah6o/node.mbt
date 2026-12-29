'use strict';
const { createJiti } = require('jiti');
const jiti = createJiti(__filename, { fsCache: false });
const a = jiti('./math.ts');
const b = jiti('./math.ts');
console.log(JSON.stringify([a.default, a.total({ count: 9, unit: a.Unit.small }), a === b]));
