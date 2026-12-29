'use strict';
const { createInterface } = require('node:readline');
const { PassThrough } = require('node:stream');
const input = new PassThrough();
const rl = createInterface({
  input, output: new PassThrough(), terminal: true, prompt: '',
  history: ['frost', 'frog', 'moss', 'frame', 'frost'],
});
const snapshots = [];
const key = (name, flags = {}) => {
  rl.write(null, {name, ...flags});
  snapshots.push([rl.line, rl.cursor, rl.historyIndex]);
};
rl.write('', null);
rl.write('fr');
key('up');
key('up');
key('p', { ctrl:true });
key('n', { ctrl:true });
key('down');
key('up');
key('up');
key('up');
key('backspace');
key('up');
key('down');
key('enter');
rl.write('a💡bc');
key('left');
key('backspace', {ctrl:true, shift:true});
key('y', {ctrl:true});
key('delete', {ctrl:true, shift:true});
for (const control of [31, 31, 31, 30, 30, 30]) {
  key(undefined, {sequence:String.fromCharCode(control)});
}
key('enter');
key(undefined, { sequence:'\x1f' });
console.log(JSON.stringify(snapshots));
console.log(JSON.stringify(rl.history));
rl.close();
