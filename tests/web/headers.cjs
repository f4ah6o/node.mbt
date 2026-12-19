'use strict';
const report = value => console.log(JSON.stringify(value));
const h = new Headers([
  ['Z', '  café '], ['Cookie', 'theme=light'], ['cookie', 'lang=ja'],
  ['set-cookie', 'one=a; Path=/'], ['Set-Cookie', 'two=b; Path=/'],
  ['x-data', 'A,B'], ['X-Data', 'C'], ['Alpha', ''],
]);
report([...h]);
report([h.get('COOKIE'), h.get('set-cookie'), h.getSetCookie(), h.has('alpha'), h.get('missing')]);
const copy = new Headers(h);
copy.set('X-DATA', 'changed');
copy.delete('alpha');
copy.set('Set-Cookie', 'replacement');
report([[...copy.keys()], [...copy.values()], h.get('x-data'), h.getSetCookie().length]);
const seen = [];
const live = new Headers({ a: 'x', c: 'y' });
live.forEach((value, key, self) => {
  if (key === 'a') self.append('b', 'inserted');
  seen.push([key, value]);
});
report(seen);
for (const run of [
  () => new Headers([['a']]), () => new Headers(null), () => h.get('bad key'),
  () => h.append('bad:name', 'x'), () => h.set('bad', '中'),
  () => h.set('bad', 'a\rb'), () => h.set('bad', 'a\0b'),
  () => h.get(), () => h.append('missing'),
]) {
  try { run(); console.log('accepted'); } catch (error) { console.log(error.name); }
}
report([Object.prototype.toString.call(h), h.entries === h[Symbol.iterator]]);
