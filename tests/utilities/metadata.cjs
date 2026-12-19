'use strict';
const u = require('node:util');
const print = (...args) => console.log(JSON.stringify(args));
// The strings below are synthetic. No environment file or process variables
// are consulted by this test.
for (const text of [
  'Z=two\nA=first\nA=second\nB=3#comment\nEMPTY=\n',
  'export COLOR=blue\n\tSPACED  =  v  # comment\nMULTI="a\nb"\nQ="x#y"',
  'A="hello\\nworld"\r\nB=\'test\\n\'\r\nC=`a b`\nD=x=y\n',
  'A="unterminated\nB=2\n__proto__=data\nC=3\n'
]) {
  const parsed = u.parseEnv(text);
  print(Object.getPrototypeOf(parsed) === null, parsed);
}
for (const source of [
  'TeXT/Plain; Charset=UTF-8; FOO="a b"; foo=other',
  'image/svg+xml; flag; empty=""; test="a;b"; repeated=x; REPEATED=y',
  'application/json', 'text/xml; x="a\\"b";z=1', 'not a MIME type'
]) {
  const parsed = u.MIMEType.parse(source);
  if (!parsed) { print('invalid'); continue; }
  print(parsed.essence, parsed.params.get('CHARSET'), String(parsed), [...parsed.params]);
  parsed.params.set('X', 'two " words');
  parsed.params.delete('fOo');
  parsed.type = 'EXAMPLE';
  print(parsed, String(parsed.params));
}
for (const fn of [
  () => new u.MIMEType('x'), () => new u.MIMEParams().set('a b', 'x'),
  () => u.getCallSites(0), () => u.getCallSites('bad'), () => u.getCallSites({ sourceMap: 1 }),
  () => u.markPromiseAsHandled(null)
]) {
  try { fn(); } catch (e) { print(e.name, e.code); }
}
function probe() {
  const [site] = u.getCallSites(1);
  print(site.functionName, site.scriptName.endsWith('metadata.cjs'), site.lineNumber > 0,
    site.column === site.columnNumber, typeof site.scriptId, Object.getPrototypeOf(site) === null);
}
probe();
u.markPromiseAsHandled(Promise.reject(new Error('handled')));
const controller = new AbortController();
const resource = {};
const done = u.aborted(controller.signal, resource);
controller.abort();
done.then(value => print(value.type, value.target === controller.signal, controller.signal.aborted));
