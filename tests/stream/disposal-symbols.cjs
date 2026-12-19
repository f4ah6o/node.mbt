const vm = require('node:vm');
for (const key of ['dispose', 'asyncDispose']) {
  const symbol = Symbol[key];
  const foreign = vm.runInNewContext('Symbol.' + key);
  const descriptor = Object.getOwnPropertyDescriptor(Symbol, key);
  console.log(key, symbol.description, Symbol.keyFor(symbol), symbol === foreign,
    descriptor.enumerable, descriptor.configurable, descriptor.writable);
}
