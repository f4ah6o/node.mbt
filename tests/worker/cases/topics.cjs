const { BroadcastChannel, receiveMessageOnPort } = require('worker_threads');
const a = new BroadcastChannel('α');
const b = new BroadcastChannel('α');
const c = new BroadcastChannel('β');
a.postMessage({ value: 7 });
console.log(a.name, receiveMessageOnPort(b).message.value, receiveMessageOnPort(c));
let count = 0;
a.onmessage = ({ data }) => {
  count += data;
  if (count === 3) {
    a.close(); b.close(); c.close();
    console.log('sum', count);
  }
};
b.postMessage(1);
b.postMessage(2);
