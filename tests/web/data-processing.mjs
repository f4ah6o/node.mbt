import internalDataURL from 'internal/data_url';
const { dataURLProcessor } = internalDataURL;

for (const input of [
  'data:,plain+text?query#fragment', 'data:;charset=iso-8859-1,%E9',
  'data:text/plain;v="A,quoted', 'data:text/plain;a=x;A=y,dup',
  'data:;charset =x,y', 'data:;charset= x,y', 'data:,é%ff%00%aZ',
  'data:application/octet-stream; BASE64,QUJD%20AA==',
  'data:text/plain;base64,YQ', 'data:text/plain;base64,YQ%3D%3D#',
  'data:text/plain;base64,QQ=', 'data:;base64,A', 'data:,', 'data:',
]) {
  const result = dataURLProcessor(new URL(input));
  console.log(JSON.stringify([input, result === 'failure' ? result :
    [result.mimeType.toString(), result.body.constructor.name, [...result.body]]]));
  for (const method of ['GET', 'HEAD']) {
    try {
      const r = await fetch(input, { method });
      console.log(JSON.stringify([method, r.url, r.status, r.headers.get('content-type'), [...await r.bytes()]]));
    } catch (e) {
      console.log(JSON.stringify([method, e.name, e.message, e.cause?.name, e.cause?.message]));
    }
  }
}
for (const value of ['', '/page', '//invalid', 'http://[', null, 123]) {
  try { new Request(value); }
  catch (e) { console.log(e.name, e.message, e.cause?.name, e.cause?.code); }
}
