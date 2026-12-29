import readline from 'node:readline';
import { PassThrough } from 'node:stream';

for (const kind of ['sync', 'callback', 'promises']) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.columns = 16;
  const events = [];
  output.on('data', chunk => events.push(String(chunk)));
  const complete = part => {
    events.push(['input',part]);
    return [['水曜日', '水平', '', '水上', '水'], part];
  };
  const completer = kind === 'callback' ? (part, cb) => cb(null, complete(part)) : complete;
  const api = kind === 'promises' ? readline.promises : readline;
  const rl = api.createInterface({ input, output, terminal:true, completer, prompt:'? ' });
  rl.on('pause', () => events.push('paused'));
  rl.on('resume', () => events.push('resumed'));
  rl.write('み!');
  rl.write(null, {name:'left'});
  for (let i = 0; i < 2; i++) {
    rl.write(null, {name:'tab'});
    events.push(['immediate', rl.line, rl.cursor]);
    await Promise.resolve();
    events.push(['later', rl.line, rl.cursor]);
  }
  rl.close();
  console.log(JSON.stringify([kind,events]));
}
