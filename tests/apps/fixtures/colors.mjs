import { Command, Option } from 'commander';

const command = new Command('colors')
  .addOption(new Option('-c, --color <name>').choices(['red', 'blue']).default('blue'))
  .argument('<item>')
  .parse();
console.log(command.opts().color, command.args[0]);
