'use strict';

const { grpc, Exchange, frame, check, metadata, credentials } = require('./contract.cjs');
const secure = process.argv[3] === 'tls';
const target = (secure ? 'localhost:' : '127.0.0.1:') + process.argv[2];
const client = new Exchange(target, credentials(secure, false));
const options = { deadline: Date.now() + 4500 };
const records = [];

function response(start) {
  return new Promise((resolve, reject) => {
    let header, result;
    const call = start((err, data) => {
      if (err) reject(err);
      else result = data;
    });
    call.on('metadata', meta => { header = meta.get('x-response-bin')[0]?.toString('hex'); });
    call.on('status', status => {
      if (status.code === 0) resolve([result, header, status.metadata.get('x-complete')[0]]);
      else reject(Object.assign(new Error('RPC failed'), status));
    });
  });
}

async function run() {
  const input = frame(1);
  const meta = metadata('x-value-bin', Buffer.from([0, 127, 128, 255]));
  const [echo, header, trailer] = await response(cb => client.echo(input, meta, options, cb));
  if (header !== 'ff807f00' || trailer !== 'yes') throw new Error('missing metadata');
  records.push(['echo', check(echo, { ...input, text: input.text + '!' }), header, trailer]);
  const frames = [1, 2, 3, 4].map(frame);
  const [joined, , complete] = await response(cb => {
    const call = client.join(options, cb);
    for (const chunk of frames) call.write(chunk);
    call.end();
    return call;
  });
  records.push(['join', check(joined, { seq: frames.length, text: frames.map(f => f.text).join(' '),
    data: Buffer.concat(frames.map(f => f.data)) }), complete]);
  const pieces = [];
  for await (const chunk of client.split({ seq: frames.length }, options)) {
    pieces.push(check(chunk, frames[pieces.length]));
  }
  if (pieces.length !== frames.length) throw new Error('incomplete response stream');
  records.push(['split', pieces]);
  const chat = client.chat(options);
  chat.write(frames[0]);
  const replies = [];
  for await (const chunk of chat) {
    const sent = frames[replies.length];
    replies.push(check(chunk, { seq: sent.seq, text: '返信 ' + sent.text, data: Buffer.from(sent.data).reverse() }));
    if (replies.length === frames.length) chat.end();
    else chat.write(frames[replies.length]);
  }
  if (replies.length !== frames.length) throw new Error('incomplete conversation');
  records.push(['chat', replies]);
  try {
    await response(cb => client.echo({ seq: 0 }, options, cb));
    throw new Error('missing invalid argument status');
  } catch (err) {
    if (err.code !== grpc.status.INVALID_ARGUMENT || err.metadata.get('x-complete')[0] !== 'yes') throw err;
    records.push(['invalid', err.code, err.details]);
  }
  const [end] = await response(cb => client.stop({}, options, cb));
  records.push(['stop', end.seq, end.text]);
  console.log(JSON.stringify(records));
  console.log('CLIENT_DONE');
}
run().catch(err => {
  console.error('RPC_ERROR', records.length, err.code || err.name, err.details || err.message);
  process.exitCode = 1;
}).finally(() => client.close());
