'use strict';
const { inspect } = require('node:util');

const headers = new Headers([['X-Name', 'a'], ['x-name', 'b'], ['Set-Cookie', 'c=1'], ['set-cookie', 'd=2']]);
console.log(inspect(headers));
const clone = new Headers(headers);
clone.set('x-NAME', 'changed');
console.log(inspect(clone));
console.log(JSON.stringify(clone.getSetCookie()));
const form = new FormData();
form.append('time', 'noon');
form.append('room', 'a');
form.append('time', 'night');
console.log(inspect(form));

for (const fn of [
  () => Headers.prototype.get.call(null, 'a'),
  () => Headers.prototype.entries.call(null),
  () => FormData.prototype.append.call({}, 'x', 'b'),
  () => Request.prototype.clone.call({}),
  () => Response.prototype.status,
]) {
  try { fn(); console.log('accepted'); }
  catch (error) { console.log(error.name, error.code, error.message); }
}
