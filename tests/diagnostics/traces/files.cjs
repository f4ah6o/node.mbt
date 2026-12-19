'use strict';
const fs = require('node:fs');
const trace = require('node:trace_events').createTracing({ categories: ['node.fs', 'node.fs_dir'] });
fs.writeFileSync('sample', '冬sun');
trace.enable();
const fd = fs.openSync('sample', 'r');
const buffer = Buffer.alloc(6);
fs.readSync(fd, buffer, 0, buffer.length, 0);
fs.closeSync(fd);
console.log(buffer.toString());
const dir = fs.opendirSync('.');
dir.readSync();
dir.closeSync();
fs.open('sample', 'r', (error, handle) => {
  if (error) throw error;
  fs.read(handle, buffer, 0, buffer.length, 0, (error, count) => {
    if (error) throw error;
    console.log(count, buffer.toString());
    fs.close(handle, error => {
      if (error) throw error;
      fs.stat('missing', error => {
        console.log(error.code);
        fs.opendir('.', (error, cursor) => {
          if (error) throw error;
          cursor.close(error => {
            if (error) throw error;
            trace.disable();
            fs.unlinkSync('sample');
          });
        });
      });
    });
  });
});
