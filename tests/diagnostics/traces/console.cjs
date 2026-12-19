'use strict';
console.count('counter');
console.count('counter');
console.countReset('counter');
console.time('課題\\time');
setImmediate(() => {
  console.timeLog('課題\\time', 'marker');
  setImmediate(() => console.timeEnd('課題\\time'));
});
