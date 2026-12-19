import { createSSRApp } from 'vue';
import { renderToString } from '@vue/server-renderer';
import Counter from './out/Counter.mjs';
const app = createSSRApp(Counter, { count: 21, label: '集計 & 明細' });
console.log(await renderToString(app));
