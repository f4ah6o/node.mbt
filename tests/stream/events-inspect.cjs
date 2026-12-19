const { inspect } = require('node:util');
const ac = new AbortController();
for (const options of [{}, {depth:-1}, {depth:0}, {depth:1}, {depth:null}, {colors:true}, {compact:false}]) {
  for (const value of [ac, ac.signal, new EventTarget(), AbortSignal.abort('dummy')])
    console.log(JSON.stringify(inspect(value, options)));
}
