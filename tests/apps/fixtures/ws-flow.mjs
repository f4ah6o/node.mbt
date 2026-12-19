// This client runs on each runtime against an independent Node + ws server.
const url = 'ws://127.0.0.1:' + Number(process.argv[2]) + '/echo';
const socket = new WebSocket(url, ['binary', 'text']);
const reply = Uint8Array.from({ length: 65536 }, (_, i) => i & 255);
const expected = ['echo:日本語', Uint8Array.of(3, 2, 1), reply.slice().reverse()];
socket.binaryType = 'arraybuffer';
console.log(socket.readyState, socket.url === url);
try { socket.send('early'); } catch (error) { console.log(error.name); }
socket.onopen = () => {
  console.log(socket.readyState, socket.protocol, socket.binaryType);
  for (const args of [[1001], [1000, 'a'.repeat(124)]]) {
    try { socket.close(...args); } catch (error) { console.log(error.name); }
  }
  socket.send('日本語');
  socket.send(new Blob([Uint8Array.of(1, 2, 3)]));
  socket.send(reply);
};
socket.onmessage = event => {
  const next = expected.shift();
  if (typeof next === 'string') {
    if (event.data !== next) throw new Error('wrong text message');
    console.log('text', event.data);
  } else {
    if (!(event.data instanceof ArrayBuffer) || !Buffer.from(event.data).equals(next))
      throw new Error('wrong binary message');
    console.log('binary', event.data.byteLength);
  }
  if (!expected.length) socket.close(1000, 'done');
};
socket.onclose = event => {
  console.log('closed', event.code, event.reason, event.wasClean);
  if (expected.length || !event.wasClean) process.exitCode = 1;
};
socket.onerror = event => {
  console.error(event.message);
  process.exitCode = 1;
};
