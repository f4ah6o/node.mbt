'use strict';

const backing = Buffer.alloc(15, 0xaa);
const view = backing.subarray(2, 12);
const rows = [];
for (const name of ['UInt', 'Int']) {
  const unsigned = name === 'UInt';
  for (const order of ['LE', 'BE']) {
    for (const width of [1, 2, 3, 4, 5, 6]) {
      const max = 2 ** (width * 8 - (unsigned ? 0 : 1)) - 1;
      const values = [unsigned ? 0 : -max - 1, max, unsigned ? 0x63 : -0x63];
      for (const value of values) {
        const key = name + order;
        const end = view['write' + key](value, 1, width);
        const result = [key, width, end, view.toString('hex', 1, end), view['read' + key](1, width)];
        if ([1, 2, 4].includes(width)) {
          const fixed = name + width * 8 + (width === 1 ? '' : order);
          result.push(view['write' + fixed](value, 2), view['read' + fixed](2));
        }
        rows.push(result);
      }
    }
  }
}

for (const order of ['LE', 'BE']) {
  for (const [name, value] of [['BigInt64', -0x123456789abcn], ['BigUint64', 0xffffffffffffffffn],
    ['Float', -12.25], ['Double', 1 / 8]]) {
    const key = name + order;
    const end = view['write' + key](value, 1);
    rows.push([key, end, view.toString('hex', 1, end), String(view['read' + key](1))]);
  }
}
console.log(JSON.stringify([rows, backing.toString('hex'), view.readUint16LE === view.readUInt16LE]));
