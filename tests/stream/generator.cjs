'use strict';
const { pipeline, promises } = require('node:stream');
async function* transform(input) {
  for await (const number of input) yield number*2;
}
(async()=>{
  const log = [];
  const value = await promises.pipeline([1,2,3],transform);
  log.push(['result',value]);
  let output;
  const finished = new Promise((resolve,reject) => {
    output = pipeline([1,2,3],transform,(err,value) => {
      if (err) return reject(err);
      log.push(['callback',value]);
      resolve();
    });
  });
  log.push([output.constructor.name,output.readableObjectMode,output.writableObjectMode]);
  const values = [];
  for await (const n of output) values.push(n);
  log.push(values);
  await finished;
  try {
    await promises.pipeline([1,2,3],async function*(input) {
      for await (const n of input) throw Error('bad input '+n);
    });
  } catch (error) { log.push(error.message); }
  console.log(JSON.stringify(log));
  console.log('complete');
})().catch(err=>{ console.error(err); process.exitCode=1; });
