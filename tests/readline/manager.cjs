'use strict';
const { createInterface } = require('node:readline');
const { PassThrough } = require('node:stream');
const input = new PassThrough(), output = new PassThrough();
const rl = createInterface({ terminal:true, input, output,
  history:['abc', 'unmatched', 'abc2'], historySize:4, removeHistoryDuplicates:true });
const manager = rl.historyManager;
console.log(manager.constructor.name, manager.history === rl.history, manager.size, manager.index, manager.isFlushing);
rl.write('ab');
for (const name of ['up','up','up','up','down','down','down','down']) {
  rl.write(null, { name });
  console.log(JSON.stringify([name, rl.line, rl.cursor, manager.index,
    manager.canNavigateToPrevious(), manager.canNavigateToNext()]));
}
rl.line = 'preamble\nfinal';
console.log(JSON.stringify([manager.addHistory(), manager.history]));
rl.setupHistoryManager({ history:['red', 'green', 'blue'], size:3 });
const next = rl.historyManager;
console.log(next !== manager, next.history === rl.history, next.size, next.index, rl.isFlushing);
console.log(next.navigateToPrevious('gr'), next.index, next.navigateToNext('gr'), next.index);
next.history = ['orange', 'lemon'];
next.index = 1;
console.log(JSON.stringify([rl.history, rl.historyIndex, manager.history]));
rl.close();
