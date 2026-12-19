'use strict';
const { Console } = require('node:console');
const { PassThrough, Transform } = require('node:stream');
const stdout = new PassThrough().setEncoding('utf8');
const stderr = new PassThrough().setEncoding('utf8');
const c = Console({
  stdout, stderr, colorMode:false, groupIndentation:3,
  inspectOptions:new Map([[stdout, { depth:0 }], [stderr, { depth:2 }]]),
});
const output = c.log;
output('value %i %s', 3.5, 'ok');
c.group('level');
c.groupCollapsed('child');
c.count('visits');
c.count('visits');
c.countReset('visits');
c.count('visits');
c.log('first\nsecond');
const nested = { left:{ inside:1 }, right:[2,3] };
c.log(nested);
c.warn(nested);
c.groupEnd();
c.dir(nested, { depth:1 });
c.assert(false, 'wrong %d', 42);
c.assert(false, null, 'bad');
c.groupEnd();
c.groupEnd();
console.log(JSON.stringify([stdout.read(), stderr.read()]));
const sink = new Transform({ transform(buffer, enc, done) { done(null, buffer); } });
const color = new Console({ stdout:sink, inspectOptions:{ colors:true } });
color.table([
  { method:'POST', route:'日本語', pending:'❌', retry:1 },
  { method:'GET', route:'😀', pending:'✅', retry:0 },
]);
console.log(JSON.stringify(sink.read().toString()));
console.log(c instanceof Console, console instanceof Console, c.log.name, c.log.length);
for (const opts of [{}, {stdout, groupIndentation:1.5}, {stdout, colorMode:'always'},
                    {stdout, inspectOptions:null}, {stdout, colorMode:false, inspectOptions:{ colors:true }}]) {
  try { new Console(opts); } catch (error) { console.log(error.name, error.code); }
}
