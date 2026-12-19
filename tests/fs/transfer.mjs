import { MessageChannel } from 'node:worker_threads';
import { once } from 'node:events';
import { open, writeFile } from 'node:fs/promises';

await writeFile('data', '0123456789');
const { port1, port2 } = new MessageChannel();
const source = await open('data');
let closes = 0;
source.on('close', () => closes++);
function attempt(handle) {
  try { port1.postMessage(handle, [handle]); }
  catch (error) { console.log(error.name, error.code, error.message); }
}
const first = source.read(Buffer.alloc(2));
attempt(source);
console.log((await first).buffer.toString());
const receiver = once(port2, 'message');
port1.postMessage({ x: source, y: source }, [source]);
console.log('removed', source.fd, closes);
try { await source.read(); }
catch (error) { console.log(error.code, error.syscall, error.message); }
await source.close();
const [{x, y}] = await receiver;
console.log(x === y, x.fd > -1, await x.readFile('utf8'));
const closing = x.close();
attempt(x);
await closing;
const readSource = await open('data');
const stream = readSource.createReadStream({ start: 2, end: 7 });
attempt(readSource);
const contents = [];
for await (const chunk of stream) contents.push(chunk);
console.log('read', Buffer.concat(contents).toString());
const webSource = await open('data');
const web = webSource.readableWebStream();
attempt(webSource);
await web.cancel();
const again = once(port2, 'message');
port1.postMessage(webSource, [webSource]);
const [received] = await again;
console.log('web', await received.readFile('utf8'));
await received.close();
port1.close();
port2.close();
console.log('done');
