'use strict';
const dc = require('node:diagnostics_channel');
const symbol = Symbol('test');
const topic = dc.channel(symbol);
console.log(dc.channel(symbol) === topic, dc.channel(Symbol('test')) === topic);
const history = [];
const remove = value => {
  history.push('begin-' + value);
  dc.unsubscribe(symbol, remove);
  topic.subscribe(x => history.push('added-' + x));
};
const log = (value, name) => history.push(String(name) + '-' + value);
dc.subscribe(symbol, remove);
topic.subscribe(log);
topic.subscribe(log);
topic.publish('first');
topic.unsubscribe(log);
topic.publish('second');
console.log(JSON.stringify(history));
console.log(topic.unsubscribe(log), topic.unsubscribe(log), dc.hasSubscribers(symbol));
for (const test of [() => dc.channel(null), () => topic.subscribe(false), () => dc.tracingChannel(1)]) {
  try { test(); } catch (error) { console.log(error.name, error.code); }
}
