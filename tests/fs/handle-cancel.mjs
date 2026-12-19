import fs from 'node:fs';
import { promises as io } from 'node:fs';

const emit = (...values) => console.log(JSON.stringify(values));
const immutable = target => typeof target === 'object' && target !== null ?
  new Proxy(target, {
    get(object, key, receiver) { return immutable(Reflect.get(object, key, receiver)); },
    set() { throw new Error('Mutated a read-only option'); },
    defineProperty() { throw new Error('Mutated a read-only option'); }
  }) : target;
const input = Buffer.alloc(1050003, 42);
fs.writeFileSync('input', input);
for (const byHandle of [false, true]) {
  for (const early of [true, false]) {
    const ac = new AbortController();
    const handle = await io.open('input', 'r');
    try {
      if (early) ac.abort('pre-cancelled');
      const opts = immutable({ signal: ac.signal });
      const pending = byHandle ? handle.readFile(opts) : io.readFile(handle, opts);
      if (!early) queueMicrotask(() => ac.abort('in flight'));
      await pending;
      throw new Error('Expected the read to be cancelled');
    } catch (error) {
      emit(byHandle, early, error.name, error.code, error.cause);
      const { buffer, bytesRead } = await handle.read({ position: 0, length: 4 });
      emit(bytesRead, buffer.subarray(0, bytesRead).toString('hex'), handle.fd >= 0);
    } finally {
      await handle.close();
    }
  }
}
for (const write of ['writeFile', 'appendFile']) {
  const ac = new AbortController();
  const handle = await io.open('output', 'w+');
  let closed = false;
  async function* pieces() {
    try {
      yield 'one';
      ac.abort('after first');
      yield 'two';
    } finally { closed = true; }
  }
  try { await handle[write](pieces(), immutable({ signal: ac.signal })); }
  catch (error) { emit(write, closed, error.name, error.code, error.cause); }
  finally { await handle.close(); }
  emit(await io.readFile('output', 'utf8'));
}
console.log('done');
