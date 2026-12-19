import { render } from 'svelte/server';
import Counter from './out/Counter.mjs';
const result = await render(Counter, { props: { count: 21, label: '集計 & 明細' } });
console.log(result.body);
