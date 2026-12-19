'use strict';
const { createInterface } = require('node:readline');
const { PassThrough } = require('node:stream');
function editor() {
  const rl = createInterface({ input:new PassThrough(), terminal:true });
  const press = code => {
    const [mod, name] = code.includes('-') ? code.split('-') : ['', code];
    rl.write(null, { name, ctrl:mod === 'ctrl', meta:mod === 'meta' });
  };
  return { rl, press };
}

for (const text of ['foo bar.hop/zoo', '  foo_bar  one::two  ', 'abc一二三😀東京 /_.:: tail',
                    'a   b', '    ', 'xx\t  yy-z', 'ab☃...😀🔥 cd', 'α１２　x']) {
  const { rl, press } = editor();
  rl.write(text);
  for (const command of ['meta-b', 'meta-f', 'ctrl-left', 'ctrl-right']) {
    const positions = [];
    let previous = rl.cursor;
    do {
      press(command);
      if (rl.cursor === previous) break;
      positions.push(rl.cursor);
      previous = rl.cursor;
    } while (positions.length <= text.length);
    console.log(JSON.stringify([text, command, positions]));
  }
  rl.close();
}

for (const sequence of ['ctrl-w ctrl-y', 'ctrl-backspace ctrl-y', 'meta-backspace ctrl-y',
                        'ctrl-delete ctrl-y', 'meta-d ctrl-y', 'ctrl-k ctrl-u ctrl-y meta-y meta-y',
                        'ctrl-k ctrl-u ctrl-y left meta-y', 'ctrl-u ctrl-k ctrl-y meta-y ctrl-y']) {
  const { rl, press } = editor();
  rl.write('abc.-de fg   xy.z');
  rl.cursor = 11;
  const states = [];
  for (const command of sequence.split(' ')) {
    press(command);
    states.push([rl.line, rl.cursor]);
  }
  console.log(JSON.stringify([sequence, states]));
  rl.close();
}
{
  const { rl, press } = editor();
  for (let i = 0; i < 42; ++i) {
    rl.write('word' + i);
    press('ctrl-u');
  }
  press('ctrl-y');
  const ring = [rl.line];
  for (let i = 0; i < 34; ++i) { press('meta-y'); ring.push(rl.line); }
  console.log(JSON.stringify(ring));
  rl.close();
}
console.log('complete');
