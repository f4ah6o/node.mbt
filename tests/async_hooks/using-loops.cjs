'use strict';
const log = [];
const resource = id => ({id,[Symbol.dispose](){log.push('dispose:'+id)}});
for (using x of [resource(1),resource(2),resource(3)]) {
  log.push(x.id);
  if (x.id === 1) continue;
  if (x.id === 2) break;
}
for (using x = resource(4), y = resource(5); ; ) {
  log.push([x.id,y.id]);
  break;
}
function testReturn() {
  for (using item of [resource(6)]) return item.id;
}
log.push(testReturn());
try {
  for (using item of [resource(7)]) throw new Error(String(item.id));
} catch (e) { log.push(e.message); }
let using;
for (using of [8]) log.push(using);
log.push(using instanceof Object);
for (const declaration of [
  'using x;', 'using x = null; x = 1;', 'using x = null; const x = 0;',
  'for (using x in {}) {}', 'switch (1) { case 1: using x = null; }',
  'if (true) using x = null;', '{ using x = 1, y = ; }', 'using = 1;',
]) {
  try { Function('using',declaration)(0); log.push('ok'); } catch (e) { log.push(e.name); }
}
(async function() {
  const using = value => value * 2;
  log.push(await using(9));
  for await (await using item of [1,2].map(id=>({
    id, async [Symbol.asyncDispose](){ await 0; log.push('finish:'+id); }
  }))) {
    log.push('await:'+item.id);
  }
  console.log(JSON.stringify(log));
  console.log('complete');
})().catch(e => { console.error(e); process.exitCode=1; });
