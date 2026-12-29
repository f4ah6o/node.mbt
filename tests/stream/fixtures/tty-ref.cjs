'use strict';
const { internalBinding } = require('internal/test/binding');
const { TTY } = internalBinding('tty_wrap');
const output = process.stdout;
const collect = () => [
  process._getActiveHandles().filter(item => item === handle).length,
  process.getActiveResourcesInfo().filter(v => v === 'TTYWrap').length,
];
const start = process.getActiveResourcesInfo().filter(v => v === 'TTYWrap').length;
const handle = new TTY(0);
const events = [start, collect()];
handle.onread = () => {};
handle.readStart();
events.push(collect());
for (const op of ['unref', 'unref', 'ref', 'ref', 'readStop', 'readStart', 'unref']) {
  handle[op]();
  events.push([op, collect()]);
}
handle.close(() => {
  events.push(['closed', collect()]);
  output.write(JSON.stringify(events) + '\n');
});
