'use strict';
const tty = require('node:tty');
const { Socket } = require('node:net');
const fs = require('node:fs');
const fd = fs.openSync(__filename, 'r');
try {
  const values = [fd, -1, 1.25, 2 ** 31, '0', null, undefined, {}];
  console.log(JSON.stringify(values.map(tty.isatty)));
  for (const Stream of [tty.ReadStream, tty.WriteStream]) {
    console.log(JSON.stringify([Stream.name, Stream.prototype instanceof Socket,
                                Object.getPrototypeOf(Stream) === Socket, Object.keys(Stream.prototype)]));
    for (const value of values) {
      for (const construct of [true, false]) {
        try {
          const stream = construct ? new Stream(value) : Stream(value);
          console.log('opened');
          stream.destroy();
        } catch (error) {
          console.log(JSON.stringify([error.name, error.code, error.message, error.info,
                                      error.errno, error.syscall]));
        }
      }
    }
  }
  console.log(fs.fstatSync(fd).isFile());
} finally {
  fs.closeSync(fd);
}
