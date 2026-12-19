import fs from 'node:fs';
import { resolve } from 'node:path';
import { createHook } from 'node:async_hooks';

function outcome(path) {
  const st = fs.lstatSync(path);
  return st.isSymbolicLink() ? fs.readlinkSync(path).split('/').pop() : fs.readFileSync(path, 'utf8');
}
async function exercise(copy) {
  const data = [];
  for (const [first, second] of [
    ['dir', 'dir'], ['dir', 'dir/child'], ['dir/child', 'dir'], ['file', 'file'],
    ['file', 'other'], ['file', null],
  ]) {
    fs.mkdirSync('dir/child', { recursive: true });
    fs.writeFileSync('file', 'one');
    fs.writeFileSync('other', 'two');
    fs.symlinkSync(resolve(first), 'src');
    if (second === null) fs.writeFileSync('dest', 'keep');
    else fs.symlinkSync(resolve(second), 'dest');
    try { await copy('src', 'dest', { recursive: true, force: false }); data.push('ok'); }
    catch (err) { data.push(err.code); }
    data.push(outcome('dest'));
    fs.unlinkSync('src');
    fs.unlinkSync('dest');
  }
  const time = 1600000000;
  fs.utimesSync('dir/child', time, time);
  fs.utimesSync('dir', time, time);
  await copy('dir', 'tree', { recursive: true, preserveTimestamps: true });
  data.push(fs.statSync('tree').mtimeMs, fs.statSync('tree/child').mtimeMs);
  for (const opts of [{ recursive: true, force: false, errorOnExist: true },
                      { verbatimSymlinks: undefined }, [], () => {}]) {
    try { await copy('dir', 'tree', opts); data.push('unexpected'); }
    catch (err) { data.push(err.code); }
  }
  fs.rmSync('tree', { recursive: true });
  console.log(JSON.stringify(data));
}
await exercise(fs.cpSync);
await exercise(fs.promises.cp);

// A new destination must be created atomically after validation. An entry
// that appears in the meantime must not redirect a copy to another directory.
fs.writeFileSync('dir/child/file', 'a');
fs.mkdirSync('other-dir');
let created = false;
const hook = createHook({
  init(id, type) {
    if (!created && type === 'FSREQCALLBACK') {
      created = true;
      fs.symlinkSync('other-dir', 'late');
    }
  },
}).enable();
try { await fs.promises.cp('dir', 'late', { recursive: true }); }
catch (err) { console.log(err.code, err.syscall); }
finally { hook.disable(); }
console.log(created, fs.lstatSync('late').isSymbolicLink(), fs.existsSync('other-dir/child/file'));
console.log('done');
