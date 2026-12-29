'use strict';
const fs = require('node:fs');
const hooks = require('node:async_hooks');
const { internalBinding } = require('internal/test/binding');
const records = [];
const hook = hooks.createHook({
  init(id, type) {
    if (type === 'TTYWRAP') records.push(['init', type]);
  },
}).enable();
function descriptor(object, name) {
  const d = Object.getOwnPropertyDescriptor(object, name);
  return [d.get?.name, typeof d.set, d.enumerable, d.configurable];
}
const count = () => process.listenerCount('SIGWINCH');
records.push(['before', count(), descriptor(process, 'stderr'), descriptor(console, '_stdout')]);
// Uppercase accesses process first and lowercase accesses console first.
for (const c of process.argv[2]) {
  const key = c.toLowerCase() === 'e' ? 'stderr' : 'stdout';
  const stream = c === c.toUpperCase() ? process[key] : console['_' + key];
  records.push([c, count(), stream === process[key], stream === console['_' + key],
                stream.isTTY, stream._type]);
  stream._refreshSize = () => records.push(['refresh', key]);
}
process.emit('SIGWINCH');
hook.disable();
const providers = internalBinding('async_wrap').Providers;
records.push(['providers', providers.TTYWRAP, hooks.asyncWrapProviders.TTYWRAP,
              providers === hooks.asyncWrapProviders, Object.getPrototypeOf(providers) === Object.prototype,
              Object.getOwnPropertyDescriptor(providers, 'TTYWRAP')]);
// Bypass the global Console so writing the result cannot initialize another TTY.
fs.writeSync(1, JSON.stringify(records) + '\n');
