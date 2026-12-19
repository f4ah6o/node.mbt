const view = new Int32Array(new SharedArrayBuffer(8));
Atomics.waitAsync(view, 0, 0, 500).value.then(() => console.log('unexpected timeout'));
Atomics.waitAsync(view, 0, 0).value.then(() => console.log('unexpected signal'));
Atomics.waitAsync(view, 1, 0).value.then(result => console.log('resolved', result));
console.log('notify', Atomics.notify(view, 1));
Promise.resolve().then(() => console.log('job'));
