'use strict';
const { Command } = require('commander');

new Command('labels')
  .description('Write one label per item')
  .option('-u, --upper', 'uppercase items')
  .requiredOption('-p, --prefix <text>', 'label prefix')
  .argument('<items...>', 'items to label')
  .action((items, options) => {
    for (const item of items)
      console.log(options.prefix + (options.upper ? item.toUpperCase() : item));
  })
  .parse();
