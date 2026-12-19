console.log(JSON.stringify([fetch.name, fetch.length, Object.getPrototypeOf(fetch) === Function.prototype]));
for (const [url, method] of [
  ['data:,hello%20there#fragment', 'GET'],
  ['data:text/plain;base64,5pel5pys', 'GET'],
  ['data:application/octet-stream,%ff%00', 'GET'],
  ['data:;charset=utf-8,hi', 'HEAD'],
  ['data:Text/PLAIN; Charset=UTF-8; charset=duplicate,ok', 'GET'],
  ['data:unknown,ok', 'GET'],
]) {
  const res = await fetch(url, { method });
  let mutable = true;
  try { res.headers.set('x-check', 'yes'); } catch { mutable = false; }
  console.log(JSON.stringify([res.url, res.type, res.status, res.statusText, [...res.headers],
    res.body === null, [...await res.bytes()], mutable]));
}
const ctrl = new AbortController();
ctrl.abort();
try { await fetch('data:,cancel', { signal: ctrl.signal }); } catch (error) { console.log(error.name); }
try { await fetch('data:malformed'); } catch (error) { console.log(error.name); }
