'use strict';

// The parent sends a signal only after checking its own disposable PTY.
const [name, listener] = process.argv[2].split('-');
const send = (...data) => process.stdout.write(JSON.stringify(data) + '\n');
const input = process.stdin;
input.setRawMode(true);
if (listener) {
  process.on(name, (sig, number) => {
    send('handled', sig, number, input.isRaw);
    process.exit(22);
  });
}
send('signal', name, input.isRaw);
setTimeout(() => process.exit(1), 5000);
