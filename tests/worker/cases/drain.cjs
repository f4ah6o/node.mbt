const { port1, port2 } = new MessageChannel();
const received = [];
port1.on('message', x => {
  received.push(x);
  port1.close();
});
port2.postMessage('first');
port2.postMessage('second');
process.on('exit', () => console.log(received.join(',')));
