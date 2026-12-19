'use strict';
const print = (...args) => console.log(JSON.stringify(args));
for (const input of [
  '?x=a+b&x=c%2Bd&q=~&foo&=hi&&', '&&a=%FF&b=%2G&c=%F0%9F%92%A1',
  { x: 'first', y: ['x', 'y'], k: null }, [['a', 1], ['a', 2], ['b', 'やあ']], null
]) {
  const p = new URLSearchParams(input);
  print(p.size, p.toString(), Array.from(p), Array.from(p.keys()), Array.from(p.values()));
  print(p.get('x'), p.getAll('x'), p.has('x'), p.has('x', 'c+d'));
  p.append('x', 'x y');
  p.append('z', " !'()~*");
  p.delete('x', 'c+d');
  p.sort();
  const seen = [];
  p.forEach((v, k, source) => seen.push([k, v, source === p]));
  print(String(p), seen);
  p.set('x', '💡');
  print(String(p));
}
const u = new URL('https://site.test/path?b=x%20y&a=~&b=2#old');
const p = u.searchParams;
p.sort();
print(u.href);
u.search = '?new=x+z';
print(p === u.searchParams, p.get('new'));
p.delete('new');
print(u.href);
u.href = 'https://other.test/?a=b';
p.append('k', 'v');
print(u.href);
for (const fn of [
  () => new URLSearchParams([['one']]), () => p.get(), () => p.set('a'),
  () => p.append('x'), () => p.has(), () => p.delete()
]) {
  try { fn(); } catch (e) { print(e.name, e.code); }
}
