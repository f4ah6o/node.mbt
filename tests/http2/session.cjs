'use strict';

const http2 = require('node:http2');
const [a, b] = require('./duplex.cjs')();
const watchdog = setTimeout(() => { throw new Error('HTTP/2 session stalled'); }, 4000);
const server = http2.performServerHandshake(a, {
  settings: { enablePush: false, maxConcurrentStreams: 13, headerTableSize: 26 },
  peerMaxConcurrentStreams: 44, remoteCustomSettings: [22],
});
const client = http2.connect('http://127.0.0.1', {
  createConnection: () => b, settings: { customSettings: { 22: 3 } },
});
function once(source, name) { return new Promise(resolve => source.once(name, resolve)); }
function snapshot(value) {
  return [value.headerTableSize, value.enablePush, value.maxConcurrentStreams, value.maxHeaderListSize,
    value.maxHeaderSize, value.initialWindowSize, value.customSettings];
}
function check(read) {
  try { return read(); } catch (err) { return [err.name, err.code]; }
}
function record(...data) { console.log(JSON.stringify(data)); }
async function update(sender, receiver, settings) {
  const before = sender.localSettings;
  const peer = receiver.remoteSettings;
  const events = [];
  sender.once('localSettings', () => events.push('ack'));
  const changed = once(receiver, 'remoteSettings');
  const completed = new Promise((resolve, reject) => {
    sender.settings(settings, (err, value, elapsed) => {
      if (err) reject(err);
      else {
        events.push('callback');
        resolve([value === sender.localSettings, elapsed >= 0]);
      }
    });
  });
  const [result, received] = await Promise.all([completed, changed]);
  record('update', events, result, received === receiver.remoteSettings, sender.pendingSettingsAck,
    snapshot(before), snapshot(peer), snapshot(sender.localSettings), snapshot(received));
}
async function main() {
  const initial = [client.localSettings, client.remoteSettings, server.localSettings, server.remoteSettings];
  record('initial', initial.map(snapshot));
  const [local, remote] = await Promise.all([
    once(client, 'localSettings'), once(client, 'remoteSettings'),
    once(server, 'localSettings'), once(server, 'remoteSettings'),
  ]);
  record('current', local === client.localSettings, remote === client.remoteSettings,
    initial[0] === local, initial[1] === remote, initial.map(snapshot), snapshot(local), snapshot(remote));
  const socket = client.socket;
  const names = ['read', 'write', 'end', 'pause', 'resume', 'emit', 'setKeepAlive', 'setNoDelay', 'setEncoding',
    'setTimeout', 'destroy', 'ref', 'unref', 'once'];
  record('socket', socket === b, socket === client.socket, socket.setTimeout(0) === client,
    names.map(key => check(() => typeof socket[key])));
  await update(server, client, { headerTableSize: 137, maxHeaderListSize: 32768 });
  await update(client, server, { headerTableSize: 123, customSettings: { 22: 5 } });
  const closed = Promise.all([once(client, 'close'), once(server, 'close')]);
  client.close();
  await closed;
  record('after', client.socket === undefined, check(() => socket.destroyed), check(() => typeof socket.read),
    snapshot(client.localSettings), Object.keys(client.remoteSettings));
  clearTimeout(watchdog);
  console.log('closed');
}
main();
