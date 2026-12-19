import * as rl from 'node:readline';
import { Readline } from 'node:readline/promises';
import { PassThrough } from 'node:stream';
const output = new PassThrough();
const data = [];
output.on('data', x => data.push(x.toString()));
const statuses = [
  rl.cursorTo(output,2),rl.cursorTo(output,2,4),rl.moveCursor(output,2,-1),
  rl.clearLine(output,-1),rl.clearLine(output,1),rl.clearLine(output,0),
  rl.clearScreenDown(output),
];
console.log(JSON.stringify([statuses,data.splice(0)]));
const commands = new Readline(output);
commands.cursorTo(11).moveCursor(8,1).rollback();
await commands.cursorTo(3,1).clearLine(1).moveCursor(-3,0).clearScreenDown().commit();
console.log(JSON.stringify(data));
console.log('complete');
