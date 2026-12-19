import { app } from 'electron';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { compose } from './parts.js';

const load = createRequire(import.meta.url);
const events = new EventEmitter();
events.once('done', () => {
  const parts = load('./parts.js');
  if (parts.compose !== compose || load('node:path') !== path) {
    throw new Error('Embedded import and createRequire disagree');
  }
  const posix = compose(path.posix, '/tmp/work', 'out.js');
  const windows = compose(path.win32, '//server/share/work', 'out.js');
  if (posix !== '/tmp/work/out.js' || windows !== '\\\\server\\share\\work\\out.js') {
    throw new Error('Unexpected path results');
  }
  console.log('emoon embedded path PASS', posix, windows);
  app.exit(0);
});
setImmediate(() => events.emit('done'));
