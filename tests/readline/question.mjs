import { createInterface, Interface } from 'node:readline/promises';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
const input = new PassThrough();
const output = new PassThrough();
const prompts = [];
output.on('data', chunk => prompts.push(chunk.toString()));
const rl = createInterface({input,output,prompt:'next> '});
console.log(JSON.stringify([rl instanceof Interface,rl instanceof readline.Interface,
  Interface === readline.promises.Interface]));
const previous = rl.getPrompt();
const answer = rl.question('answer: ');
input.write('A\n');
console.log(JSON.stringify([previous,await answer,rl.getPrompt()]));
for (const already of [true,false]) {
  const ac = new AbortController();
  if (already) ac.abort('pre');
  const pending = rl.question('abort? ', {signal:ac.signal});
  if (!already) ac.abort('during');
  try { await pending; } catch (err) { console.log(JSON.stringify([err.name,err.code,err.cause,rl.getPrompt()])); }
}
rl.close();
try { await rl.question('closed? '); } catch(e) { console.log(e.code); }
const callback = readline.createInterface({input,output});
const query = promisify(callback.question).bind(callback);
const answer2 = query('last? ');
input.end('ok\n');
console.log(JSON.stringify([await answer2,prompts]));
callback.close();
console.log('complete');
