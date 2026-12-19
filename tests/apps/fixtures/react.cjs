'use strict';
const React = require('react');
const { renderToString, renderToStaticMarkup, renderToPipeableStream, renderToReadableStream } = require('react-dom/server');
const { Writable } = require('node:stream');
const { once } = require('node:events');
const { createElement: h, Suspense, useId } = React;
const mode = process.argv[2];

function Form({ items }) {
  const id = useId();
  return h('section', null,
    h('label', { htmlFor: id }, '件数'),
    h('input', { id, type: 'number', defaultValue: items.length }),
    h('ul', null, items.map(item => h('li', { key: item }, item))));
}
function view() { return h(Form, { items: ['a & b', '<文>', '末尾'] }); }
const options = { identifierPrefix: 'ui-' };

async function pipe(element, ready) {
  const chunks = [];
  const output = new Writable({
    highWaterMark: 4,
    write(chunk, encoding, next) { chunks.push(Buffer.from(chunk)); setImmediate(next); },
  });
  const done = once(output, 'finish');
  const result = renderToPipeableStream(element, {
    ...options,
    onShellReady() {
      result.pipe(output);
      if (ready) setImmediate(ready);
    },
    onShellError(error) { output.destroy(error); },
    onError(error) { console.log('render error', error.message); },
  });
  await done;
  return Buffer.concat(chunks).toString();
}
async function main() {
  if (mode === 'markup') {
    console.log(renderToString(view(), options));
    console.log(renderToStaticMarkup(view(), options));
  } else if (mode === 'pipe') {
    console.log(await pipe(view()));
  } else if (mode === 'readable') {
    const stream = await renderToReadableStream(view(), options);
    const response = new Response(stream);
    const copy = response.clone();
    const html = await response.text();
    console.log(html, await copy.text() === html);
    await stream.allReady;
  } else if (mode === 'suspense') {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    function AsyncLabel() { return h('em', null, React.use(promise)); }
    const element = h('main', null, h(Suspense, { fallback: h('span', null, '待機') }, h(AsyncLabel)));
    console.log(await pipe(element, () => resolve('完了')));
  } else if (mode === 'reject') {
    function Broken() { throw new Error('cannot render'); }
    try { await pipe(h(Broken)); } catch (error) { console.log('shell rejected', error.message); }
  } else throw new Error('unknown mode');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
