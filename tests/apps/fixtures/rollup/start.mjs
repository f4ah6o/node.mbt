import { factor } from './helpers.mjs';
const { scale } = await import('./lazy.mjs');
console.log('集計', scale(factor));
