'use strict';
const {Command} = require('commander');
const program = new Command();
program.name('basket').description('Calculate price').requiredOption('-n, --number <number>', 'quantity', Number)
  .argument('<item>').action((item, options) => console.log(item, options.number * 21));
program.parse();
