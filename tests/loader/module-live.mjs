import fs, { readFile as current } from 'node:fs';
import * as other from 'fs';
import * as module from 'node:module';
import path, { join } from 'node:path';
const sync = module.syncBuiltinESMExports;
const log = (...args) => console.log(JSON.stringify(args));
log('shape', sync?.name, sync?.length, typeof sync);
if (typeof sync !== 'function') process.exit(1);
const previous = fs.readFile;
const originalPath = path.join;
const prop = Object.getOwnPropertyDescriptor(fs, 'readFile');
const fn = () => 23;
fs.readFile = fn;
path.join = () => 7;
fs.added = 11;
log(
  'before',
  current === previous,
  other.readFile === previous,
  fs === other.default,
  join === originalPath
);
log('sync', sync(), current(), other.readFile(), join(), 'added' in other);
delete fs.readFile;
sync();
log('deleted', typeof current, 'readFile' in other, other.readFile);
let count = 0;
Object.defineProperty(fs, 'readFile', {
  configurable: true,
  get() {
    return ++count;
  },
});
sync();
log('accessor', current, other.readFile, count);
sync();
log('refresh', current, other.readFile, count);
Object.defineProperty(fs, 'readFile', {
  configurable: true,
  get() {
    throw new RangeError('getter failed');
  },
});
try {
  sync();
} catch (error) {
  log('threw', error.name, error.message);
}
delete fs.added;
Object.defineProperty(fs, 'readFile', prop);
path.join = originalPath;
sync();
log(
  'restored',
  current === previous,
  join === originalPath,
  (await import('node:fs')).readFile === previous
);
