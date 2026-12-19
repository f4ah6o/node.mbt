const wt = require('worker_threads');
const { port1, port2 } = new wt.MessageChannel();
for (const fn of [() => wt.MessagePort(), () => wt.MessageChannel()]) {
  try { fn(); } catch (err) { console.log(err.name, err.code); }
}
const ev = new MessageEvent('message', { data: undefined, ports: [port1], origin: 1, lastEventId: 2 });
console.log(ev instanceof Event, ev.data, ev.ports[0] === port1, Object.isFrozen(ev.ports),
            typeof ev.origin, typeof ev.lastEventId);
port1.on('foo', data => console.log('on', data));
port1.addEventListener('foo', event => console.log('event', event.type, event.detail));
port1.emit('foo', 'local');
port1.on('message', data => console.log('on', data));
port1.onmessage = e => {
  console.log('event', e.data, e.ports.length);
  port1.close();
};
port2.postMessage(undefined);
