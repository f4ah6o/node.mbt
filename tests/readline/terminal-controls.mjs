import { clearLine, clearScreenDown, cursorTo, moveCursor } from 'node:readline';
import { Readline } from 'node:readline/promises';
import { PassThrough } from 'node:stream';

const screen = new PassThrough();
const writes = [];
screen.on('data', b => writes.push(b.toString()));
const controls = new Readline(screen);
for (const invalid of [
  () => clearScreenDown(null, null),
  () => clearLine(screen, 1, 'not a callback'),
  () => cursorTo(null, 1, NaN),
  () => cursorTo(screen, undefined, 2),
  () => new Readline(screen, { autoCommit: 1 }),
  () => controls.cursorTo('4'),
  () => controls.moveCursor(1, undefined),
  () => controls.clearLine(2),
  () => controls.cursorTo(1.2, 3),
]) {
  try { invalid(); console.log('accepted'); }
  catch (err) { console.log(err.name, err.code, err.message); }
}
const events = [];
function done(...args) { events.push([args.length, args[0] === null]); }
events.push(cursorTo(null, undefined, 3, done), clearLine(undefined, 0, done),
            moveCursor(screen, 0, 0, done), clearScreenDown(null, done));
events.push('returned');
await new Promise(resolve => process.nextTick(resolve));
console.log(JSON.stringify(events));
controls.cursorTo(1, 3).rollback();
await controls.cursorTo(-2, null).moveCursor(-2, 3).clearLine(-1).commit();
const immediate = new Readline(screen, { autoCommit: true });
immediate.cursorTo(3, 7).clearScreenDown().rollback();
console.log(JSON.stringify(writes));
await new Promise(resolve => process.nextTick(resolve));
console.log(JSON.stringify(writes));
