import multiply from './math.cjs';
import { label, count } from './item.mjs';
console.log(JSON.stringify([label, multiply(count, 7)]));
