import * as readline from 'node:readline/promises';
import { PassThrough } from 'node:stream';

for (const action of ['answer', 'c', 'd', 'signal', 'already']) {
  const rl = new readline.createInterface({
    input: new PassThrough(), output:new PassThrough(), terminal:true, prompt:'prefix> ',
  });
  const controller = new AbortController();
  const events = [];
  rl.on('close', () => events.push('closed'));
  if (action === 'already') controller.abort('before');
  const answer = rl.question('Q? ', {signal:controller.signal}).then(
    value => events.push(value),
    err => events.push([err.name, err.code, err.message, err.cause]));
  if (action === 'answer') rl.write('42\n');
  if (action === 'signal') controller.abort('quit');
  if (action === 'c' || action === 'd') rl.write(null, {ctrl:true, name:action});
  events.push([rl.getPrompt(), !!rl.closed]);
  await answer;
  rl.close();
  console.log(JSON.stringify([action,events]));
}
