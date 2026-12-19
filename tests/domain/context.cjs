'use strict';
const { EventEmitter } = require('node:events');
const { AsyncLocalStorage } = require('node:async_hooks');
console.log('initial', EventEmitter.usingDomains, process.domain === null);
const domain = require('node:domain');
const a = domain.create(), b = domain.createDomain();
const storage = new AsyncLocalStorage();
const labels = new Map([[a, 'outer'], [b, 'inner']]);
const current = () => labels.get(domain.active) || 'none';
const events = [];
function record(...args) { events.push([current(), storage.getStore(), ...args]); }
a.on('error', error => record('handler', error.message, error.domain === a, error.domainThrown));
b.on('error', error => record('handler', error.message, error.domain === b, error.domainThrown));
try { a.run(() => { throw new Error('recover'); }); }
catch (error) { record('caught', error.message); a.exit(); }
const source = new EventEmitter();
a.add(source);
a.add(source);
source.on('message', value => record('event', value));
source.emit('message', 7);
b.add(source);
source.emit('error', new Error('event error'));
record('members', a.members.length, b.members.length, source.domain === b);
b.remove(source);
const bound = a.bind(function (value) { record('bound', this.label, value); });
bound.call({ label:'bound this' }, 3);
const intercept = b.intercept(value => record('result', value));
intercept(null, 11);
intercept(new Error('callback error'));
storage.run('stored', () => {
  a.run(() => b.run(() => {
    record('stack', domain._stack.length);
    process.nextTick(() => { record('nextTick', domain._stack.length); throw new Error('tick error'); });
    setImmediate(() => { record('immediate'); throw new Error('immediate error'); });
  }));
});
setImmediate(() => { record('outside'); console.log(JSON.stringify(events)); });
