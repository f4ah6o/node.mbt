'use strict';
const { createInterface, emitKeypressEvents } = require('node:readline');
const { PassThrough } = require('node:stream');
const input = new PassThrough();
const output = new PassThrough();
const edits = [];
const controls = [];
output.on('data', x => controls.push(String(x)));
input.setRawMode = state => edits.push(['raw',state]);
const rl = createInterface({input,output,terminal:true,historySize:3,removeHistoryDuplicates:true});
for (const event of ['history','line','SIGINT','pause','resume','close']) {
  rl.on(event, value => edits.push([event,Array.isArray(value) ? [...value] : value]));
}
function key(name,ctrl=false) {
  rl.write(null,{name,ctrl});
  edits.push([rl.line,rl.cursor,rl.historyIndex,rl.getCursorPos()]);
}
rl.prompt();
rl.write('abc');
key('left');
rl.write('😀');
key('backspace');
key('return');
rl.write('次\nthird');
key('return');
key('up');
key('up');
key('down');
key('down');
key('c',true);
key('d',true);
console.log(JSON.stringify(edits));
console.log(JSON.stringify(controls.join('')));
const keys = new PassThrough();
emitKeypressEvents(keys);
const decoded = [];
keys.on('keypress',(ch,{name,sequence,ctrl,meta,shift}) => decoded.push([ch,name,sequence,ctrl,meta,shift]));
keys.write('aA\x1b[');
keys.write('D\x1b[1;5C\x01\r\n\x7f');
keys.end('木😀');
keys.on('end', () => {
  console.log(JSON.stringify(decoded));
  console.log('complete');
});
