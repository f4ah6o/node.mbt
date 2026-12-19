'use strict';
// Mask and reassemble text fragments and a binary payload without TCP.
const { Sender, Receiver } = require('ws');
const receiver = new Receiver({ isServer: true });
receiver.on('message', (data, binary) => {
  console.log(binary ? data.toString('hex') : data.toString('utf8'));
});
receiver.on('finish', () => console.log('finished'));
function send(opcode, data, fin) {
  const chunks = Sender.frame(Buffer.from(data), { opcode, fin, mask: true });
  for (const chunk of chunks) {
    receiver.write(chunk.subarray(0, 1));
    receiver.write(chunk.subarray(1));
  }
}
send(1, '送信', false);
send(0, '完了', true);
send(2, [0, 1, 127, 128, 255], true);
receiver.end();
