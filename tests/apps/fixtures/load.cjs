'use strict';
const library = require(process.argv[2]);
console.log(typeof library, Object.keys(library).sort().join(','));
