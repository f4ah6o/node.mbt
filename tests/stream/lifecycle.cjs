'use strict';
const { Readable, Writable, PassThrough } = require('node:stream');
const { finished } = require('node:stream/promises');
const print = x => console.log(JSON.stringify(x));
const turn = () => new Promise(resolve => setImmediate(resolve));
const record = (s, list, names) => {
  for (const key of names.split(' ')) {
    s.on(key, err => list.push(key === 'error' ? key + ':' + err.code : key));
  }
};
(async () => {
  {
    const list = [];
    const sink = new Writable({
      highWaterMark:3,
      construct(done) { list.push('construct'); setImmediate(done); },
      write(chunk, enc, done) { list.push('write:' + chunk); done(); },
      writev(entries, done) { list.push(['writev', ...entries.map(({chunk})=>String(chunk))]); done(); },
      final(done) { list.push('final'); done(); },
      destroy(err,done) { list.push('destroy'); done(err); },
    });
    record(sink,list,'prefinish finish drain error close');
    sink.cork();
    list.push(sink.write('a', ()=>list.push('a cb')));
    list.push(sink.write('bc', ()=>list.push('bc cb')));
    list.push([sink.writableCorked, sink.writableLength, sink.writableNeedDrain]);
    sink.uncork();
    sink.end('d',()=>list.push('end cb'));
    await finished(sink);
    print(list);
  }
  {
    const list = [];
    const sink = new Writable({write(chunk,encoding,done){done()}});
    record(sink,list,'prefinish finish error close');
    sink.end('a',err=>list.push('end:' + err?.code));
    list.push(sink.write('b',err=>list.push('late:' + err?.code)));
    await turn();
    print(list);
  }
  {
    const list = [];
    const source = new Readable({ read() {} });
    record(source,list,'resume data end error close');
    source.push(null);
    list.push(source.push('x'));
    await turn();
    print(list);
  }
  {
    const list = [];
    const input = new PassThrough({autoDestroy:false});
    record(input,list,'error close');
    input.destroy(new Error('canceled'));
    input.destroy(new Error('ignored'));
    await turn();
    print([list,input.destroyed,input.closed,input.errored.message]);
  }
  {
    const list = [];
    const input = new Readable({
      read(){ list.push('unexpected'); },
      construct(done) { setImmediate(done, Object.assign(new Error('bad'), {code:'EOPEN'})); },
    });
    record(input,list,'error close');
    input.resume();
    try { await finished(input); } catch (err) { list.push('caught:' + err.code); }
    await turn();
    print(list);
  }
  {
    const list = [];
    const source = new Readable({read(){},highWaterMark:3});
    source.setEncoding('utf8');
    source.on('data',v=>list.push(v));
    const bytes = Buffer.from('雪だるま');
    source.push(bytes.subarray(0,2));
    source.push(bytes.subarray(2,8));
    source.push(bytes.subarray(8));
    source.push(null);
    await finished(source);
    print(list);
  }
  {
    const list = [];
    const source = new Readable({read() { this.push('ab'); this.push(null); }});
    const sink = new Writable({write(value,enc,done){list.push(String(value));done()}});
    sink.on('pipe',src=>list.push(src===source));
    sink.on('unpipe',src=>list.push(src===source));
    source.pipe(sink);
    await finished(sink);
    print([list,source.listenerCount('data'),sink.listenerCount('drain')]);
  }
  console.log('complete');
})().catch(err=>{console.error(err);process.exitCode=1;});
