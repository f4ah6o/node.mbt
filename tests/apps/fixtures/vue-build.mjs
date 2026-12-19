import { parse, compileScript, compileTemplate, compileStyle } from '@vue/compiler-sfc';
import { readFileSync, writeFileSync } from 'node:fs';
const filename = 'Counter.vue';
const id = 'data-v-counter';
const source = readFileSync(filename, 'utf8');
const { descriptor, errors } = parse(source, { filename });
if (errors.length) throw errors[0];
const script = compileScript(descriptor, { id, genDefaultAs: 'component' });
const template = compileTemplate({
  filename, id, scoped: true, ssr: true, ssrCssVars: [],
  source: descriptor.template.content,
  compilerOptions: { bindingMetadata: script.bindings },
});
const style = compileStyle({ filename, id, scoped: true, source: descriptor.styles[0].content });
if (template.errors.length || style.errors.length) throw template.errors[0] || style.errors[0];
writeFileSync('out/Counter.mjs', [
  script.content, template.code, 'component.ssrRender = ssrRender;',
  'component.__scopeId = "data-v-counter";', 'export default component;',
].join('\n'));
writeFileSync('out/counter.css', style.code);
