'use strict';
const { PassThrough } = require('node:stream');
const { start } = require('node:repl');
const r = start({ input:new PassThrough(), output:new PassThrough(), terminal:false, prompt:'' });
r.write('const obj = { foo: { bar: 42 }, key: "foo", FOO:1, get dangerous() { globalThis.sideEffect = 1; return 1; } };\n');
r.write('const guarded = new Proxy(obj, { ownKeys() { globalThis.sideEffect = 2; return []; } });\n');
for (const query of [
  'obj.f', 'obj.F', 'obj.foo.b', 'obj.foo.bar.tofi', 'obj["foo"].b', 'obj[obj.key].b',
  'obj["f" + "oo"].b', 'obj.dangerous.to', 'guarded.f', 'Math.ma', 'console.lo',
  'fs.readFileS', 'x= obj.foo.b', 'obj?.foo?.b', '(obj.foo).b', 'obj.nope.', 'void obj.foo.b', '.he',
]) {
  r.complete(query, (error, value) => console.log(JSON.stringify([query, error?.message, value])));
}
console.log('side effect', r.context.sideEffect);
r.close();
