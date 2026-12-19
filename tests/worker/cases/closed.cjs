const { port1, port2 } = new MessageChannel();
let closed = 0;
function done() { closed++; }
port1.close(done);
port2.close(done);
const ab = new ArrayBuffer(8);
try { port1.postMessage(null, [ab, port2]); }
catch (error) { console.log(error.name, error.code, ab.byteLength); }
console.log(port1.postMessage('ignored', [ab]), ab.byteLength);
process.on('exit', () => console.log('closed', closed));
