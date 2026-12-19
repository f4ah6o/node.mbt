const address = 'ws://127.0.0.1:' + Number(process.argv[2]) + '/frames';
const socket = new WebSocket(address);
socket.binaryType = 'arraybuffer';
const bytes = Uint8Array.from({ length: 8192 }, (_, i) => (i * 7) & 255);
const expected = ['前半'.repeat(1024) + '後半'.repeat(1024), bytes, bytes, 'finished'];
socket.onopen = () => console.log('extension', socket.extensions.includes('permessage-deflate'),
  socket.extensions.includes('server_no_context_takeover'));
socket.onmessage = ({ data }) => {
  const item = expected.shift();
  if (typeof item === 'string') {
    if (data !== item) throw new Error('invalid text');
    console.log('text', data.length);
  } else {
    if (!(data instanceof ArrayBuffer) || !Buffer.from(data).equals(item)) throw new Error('invalid bytes');
    console.log('bytes', data.byteLength);
  }
  if (!expected.length) socket.close(1000, 'done');
};
socket.onerror = event => {
  console.error(event.message);
  process.exitCode = 1;
};
socket.onclose = event => {
  console.log('closed', event.code, event.reason, event.wasClean);
  if (expected.length || !event.wasClean) process.exitCode = 1;
};
