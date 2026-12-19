const vm = require('node:vm');
const { MessageChannel, MessagePort, moveMessagePortToContext } = require('node:worker_threads');
const { port1, port2 } = new MessageChannel();
const nested = new MessageChannel();
const realm = vm.createContext({ MessagePort });
realm.port = moveMessagePortToContext(port1, realm);
vm.runInContext(`
  port.onmessage = ({ data, ports }) => {
    const checks = [
      port.postMessage instanceof Function, !(port instanceof MessagePort),
      data instanceof Object, data.map instanceof Map,
      data.bytes instanceof Uint8Array, data.bytes.buffer instanceof ArrayBuffer,
      data.bytes.buffer === data.backing, data.bytes.byteOffset, data.bytes[0],
      data.map.get(data.bytes) === data, ports instanceof Array,
      ports[0] === data.nested, data.nested instanceof Object,
    ];
    port.postMessage(checks);
    data.nested.close();
    port.close();
  };
  port.start();
`, realm);
const backing = new ArrayBuffer(12);
const bytes = new Uint8Array(backing, 2, 3);
bytes[0] = 91;
const data = { backing, bytes, nested: nested.port1, map: new Map() };
data.map.set(bytes, data);
port2.once('message', checks => {
  console.log('checks', checks.join(','));
  port2.close();
  nested.port2.close();
});
port2.postMessage(data, [backing, nested.port1]);
