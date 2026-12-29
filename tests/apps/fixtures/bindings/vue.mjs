import { parse, compileTemplate } from '@vue/compiler-sfc';
import { renderToString } from '@vue/server-renderer';
import { h } from 'vue';

const filename = 'badge.vue';
const { descriptor, errors } = parse('<template><span>{{ count + 1 }}</span></template>', { filename });
const result = compileTemplate({ id: 'badge', filename, source: descriptor.template.content });
console.log(errors.length, result.errors.length, result.code);
console.log(await renderToString(h('span', { class: 'badge' }, 'count < 7')));
