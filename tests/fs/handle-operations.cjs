'use strict';
const fs = require('node:fs');
const { createHook } = require('node:async_hooks');
const fsp = fs.promises;
const fault = (message, code) => Object.assign(new Error(message), { code });

async function main() {
  const initial = await fsp.open('input', 'w+');
  const prototype = Object.getPrototypeOf(initial);
  await initial.close();
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'fd');
  const block = 512 * 1024;

  // Watch the public handle and the async resources independently. An
  // operation can reject before any transfer, or only during close.
  async function observe(method, size, failure) {
    const events = [];
    const hook = createHook({ init(id, type) {
      if (/^(FILEHANDLE|FSREQ)/.test(type)) events.push(type);
    } });
    const data = Buffer.alloc(size, 65);
    fs.writeFileSync('input', data);
    let result, seen = 0, closed = 0;
    Object.defineProperty(prototype, 'fd', { get() {
      if (++seen === 1) {
        const close = this.close;
        this.close = async () => {
          closed++;
          await close.call(this);
          if (failure === 'both' || failure === 'close') throw fault('closing', 456);
        };
      }
      if (failure === 'both' || failure === 'read fd') throw fault('operation', 123);
      return descriptor.get.call(this);
    } });
    hook.enable();
    try {
      switch (method) {
        case 'truncate': await fsp.truncate('input', 1); break;
        case 'readFile': result = (await fsp.readFile('input')).byteLength; break;
        case 'readText': result = (await fsp.readFile('input', 'utf8')).length; break;
        case 'target':
          result = (await fsp.readFile('input', { buffer: Buffer.alloc(size + 1) })).byteLength;
          break;
        case 'factory':
          result = (await fsp.readFile('input', { buffer: n => Buffer.alloc(n + 1) })).byteLength;
          break;
        default: {
          const payload = method === 'iterable' ? [data] : data;
          if (method === 'appendFile') await fsp.appendFile('output', payload);
          else await fsp.writeFile('output', payload, { flush: method === 'flush' });
          const file = fs.readFileSync('output');
          result = [file.length, file.equals(data)];
        }
      }
    } catch (error) {
      result = [error.name, error.code, error.message, error.errors?.map(e => [e.code, e.message])];
    } finally {
      hook.disable();
      Object.defineProperty(prototype, 'fd', descriptor);
    }
    console.log(JSON.stringify([method, size, failure, seen, closed, events, result]));
    if (fs.existsSync('output')) fs.unlinkSync('output');
  }

  for (const method of ['truncate', 'readFile', 'readText', 'target', 'factory',
                        'writeFile', 'appendFile', 'flush', 'iterable']) {
    for (const size of [0, 1, 32768, block, block + 1, 2 * block + 4]) {
      await observe(method, size, null);
    }
    for (const failure of ['read fd', 'close', 'both']) {
      await observe(method, block + 17, failure);
    }
  }
  console.log('done');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
