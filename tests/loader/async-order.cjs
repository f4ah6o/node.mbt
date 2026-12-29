'use strict';
const { register } = require('node:module');
const { MessageChannel, receiveMessageOnPort } = require('node:worker_threads');
const { port1, port2 } = new MessageChannel();
const code = `
import { setTimeout as delay } from 'node:timers/promises';
let port;
export function initialize(data) { port = data; port.unref() }
export async function resolve(id, context, next) {
  await delay(3);
  port.postMessage('resolve ' + id);
  return { url: id, shortCircuit: true, format: 'module' };
}
export async function load(url, context, next) {
  await delay(3);
  port.postMessage('load ' + url);
  return { source: 'globalThis.record.push("evaluate '+url+'"); export default ' + JSON.stringify(url), shortCircuit: true, format: 'module' };
}`;
const log = globalThis.record = [];
function drain(label) {
  log.push(label);
  for (;;) {
    const item = receiveMessageOnPort(port1);
    if (!item) return;
    log.push(item.message);
  }
}
register('data:text/javascript,' + encodeURIComponent(code), { data: port2, transferList: [port2] });
(async () => {
  queueMicrotask(() => drain('microtask'));
  const x = import('custom:a');
  drain('x');
  const y = import('custom:b');
  drain('y');
  const z = import('custom:a');
  drain('z');
  const [a, b, c] = await Promise.all([x, y, z]);
  drain('done');
  console.log(JSON.stringify([a.default, b.default, c === a, log]));
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => port1.close());
