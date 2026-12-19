import multiply from './math.cjs';
const { label, count } = await import('./item.mjs');
console.log(JSON.stringify([label, multiply(count, 7)]));
