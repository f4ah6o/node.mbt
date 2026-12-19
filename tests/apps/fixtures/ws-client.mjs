// Executed by the independent reference client, never by the server process.
const ws = new WebSocket('ws://127.0.0.1:' + Number(process.argv[2]) + '/echo');
ws.binaryType = 'arraybuffer';
ws.addEventListener('open', () => ws.send('日本語'));
ws.addEventListener('message', event => {
  if (typeof event.data === 'string') {
    console.log(event.data);
    ws.send(Uint8Array.of(255, 0, 1, 2));
  } else {
    console.log(JSON.stringify([...new Uint8Array(event.data)]));
    ws.close(1000, 'done');
  }
});
ws.addEventListener('close', event => console.log('close', event.code, event.reason));
ws.addEventListener('error', () => { process.exitCode = 1; });
