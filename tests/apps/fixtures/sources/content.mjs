import { parse } from 'yaml';
import { marked } from 'marked';
import postcss from 'postcss';
import assert from 'node:assert/strict';

const titles = 'title: 雪\ncolor: "#0a8"\n';
const data = 'data:text/plain;charset=UTF-8,' + encodeURIComponent(titles);
const text = { with: { type: 'text' } };
const document = await import(data, text);
const response = await fetch(data + '#top');
assert.equal(await response.text(), document.default);
const { title, color } = parse(document.default);
const css = postcss.parse('article { color: ' + color + ' }', { from: 'article.css' });
const html = marked.parse('## ' + title + '\n');
assert.equal(css.first.first.value, color);
assert.ok(html.includes(title));
console.log(JSON.stringify([html, css.toString(), response.headers.get('content-type'),
                            document === await import(data, text)]));
