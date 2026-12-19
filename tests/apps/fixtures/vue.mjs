import { createSSRApp, h, ref, onServerPrefetch, Teleport } from 'vue';
import { renderToString, renderToNodeStream, renderToWebStream } from '@vue/server-renderer';
const mode = process.argv[2];
const app = createSSRApp({
  setup() {
    const count = ref(0);
    onServerPrefetch(async () => { count.value = await Promise.resolve(7); });
    return () => h('section', { class: ['card', { active: count.value > 0 }] }, [
      h('p', { title: '"値"' }, '合計 <' + count.value + '>'),
      h(Teleport, { to: '#footer' }, h('span', null, 'a & b')),
    ]);
  },
});
const context = {};
let html = '';
if (mode === 'string') {
  html = await renderToString(app, context);
} else if (mode === 'node') {
  for await (const bytes of renderToNodeStream(app, context)) html += bytes.toString();
} else if (mode === 'web') {
  html = await new Response(renderToWebStream(app, context)).text();
} else throw new Error('unknown mode');
console.log(html, JSON.stringify(context.teleports));
