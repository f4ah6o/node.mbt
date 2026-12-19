'use strict';
// Validation and event data are independent of listener permissions.
console.log(JSON.stringify([WebSocket.length, WebSocket.prototype.send.length,
  WebSocket.prototype.close.length, WebSocket.CONNECTING, WebSocket.OPEN,
  WebSocket.CLOSING, WebSocket.CLOSED, WebSocket.prototype instanceof EventTarget]));
for (const args of [
  [], ['relative'], ['file:///tmp/sample'], ['ws://127.0.0.1/path#tag'],
  ['ws://127.0.0.1/', ''], ['ws://127.0.0.1/', ['one', 'ONE']],
  ['ws://127.0.0.1/', ['one', 'has spaces']],
]) {
  try { new WebSocket(...args); console.log('accepted'); }
  catch (error) { console.log(error.name, error.code); }
}
for (const init of [undefined, { code: 3001, wasClean: true, reason: '終了' }]) {
  const e = new CloseEvent('close', init);
  console.log(JSON.stringify([e instanceof Event, Object.prototype.toString.call(e),
    e.type, e.wasClean, e.code, e.reason]));
}
const marker = new Error('marker');
const e = new ErrorEvent('error', { message: 'failed', filename: 'app.js', lineno: 3, colno: 12, error: marker });
console.log(JSON.stringify([e instanceof Event, Object.prototype.toString.call(e), e.type,
  e.message, e.filename, e.lineno, e.colno, e.error === marker]));
