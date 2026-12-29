'use strict';
const { createInterface } = require('node:readline');
const { PassThrough } = require('node:stream');
const screen = new PassThrough();
for (const [columns, tabs, prompt, text] of [
  [5, 8, 'abcdefghij\n\n', 'x\ty\t'],
  [4, 2, 'a', '界👩‍💻'],
  [7, 6, 'x\u0301\x1b[32m>\x1b[0m ', 'a\t\t日'],
  [9, 10, '.....\n', 'A\u00adＢ\u0301㊙🈀\u200d'],
  [3, 4, '🛠️', 'A😀Ｂ'],
  [6, 8, '', 'か\u3099〈e\u0301\u00ad'],
]) {
  screen.columns = columns;
  const rl = createInterface({ input:new PassThrough(), output:screen,
    terminal:true, prompt, tabSize:tabs });
  const positions = [];
  for (const ch of text) {
    rl.write(ch);
    const { cols, rows } = rl.getCursorPos();
    positions.push([rl.cursor, cols, rows]);
  }
  console.log(JSON.stringify([rl.line, positions]));
  rl.close();
}
for (const invalid of [null, '2', false, -1, NaN, 2.75, 4294967296]) {
  try { createInterface({ input:new PassThrough(), tabSize:invalid }).close(); }
  catch (e) { console.log(e.name, e.code, e.message); }
}
