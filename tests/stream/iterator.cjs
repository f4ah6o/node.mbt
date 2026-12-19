'use strict';
const { Readable } = require('node:stream');
const wait = () => new Promise(resolve=>setImmediate(resolve));
const show = value => console.log(JSON.stringify(value));
(async()=>{
  for (const keep of [false,true]) {
    const input = new Readable({objectMode:true, read(){}});
    const events = [];
    for (const event of ['end','error','close']) input.on(event,e=>events.push([event,e?.code]));
    const it = input.iterator({destroyOnReturn:!keep});
    const requests = [it.next(),it.next(),it.return('done'),it.next()];
    input.push('first');
    input.push('second');
    const result = await Promise.all(requests);
    await wait();
    show([result,events,input.destroyed]);
    if (!keep) continue;
    input.push('remaining');
    input.push(null);
    show(await input.toArray());
  }
  for (const mode of ['pending','buffered','keep']) {
    const input = new Readable({objectMode:true, read(){
      if (this.sent) return;
      this.sent = true;
      this.push(1);
      if (mode === 'buffered') { this.push(2); this.push(null); }
    }});
    const events = [];
    input.on('error',err=>events.push(err.code));
    input.on('close',()=>events.push('close'));
    for await (const value of input.iterator({destroyOnReturn:mode !== 'keep'})) {
      events.push(value);
      break;
    }
    events.push(input.destroyed);
    await wait();
    show([mode,events]);
    input.destroy();
  }
  const never = new Readable({read(){throw Error('read called');}});
  const it = never.iterator();
  const returned = await it.return(9);
  show([returned,never.destroyed,await it.next()]);
  never.destroy();
  console.log('complete');
})().catch(error => { console.error(error); process.exitCode=1; });
