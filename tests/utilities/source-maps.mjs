import { findSourceMap, getSourceMapsSupport } from 'node:module';
import { capture } from './fixtures/mapped-inline.mjs';

const file = new URL('./fixtures/mapped-inline.mjs', import.meta.url).href;
const map = findSourceMap(file);
console.log(JSON.stringify(getSourceMapsSupport()));
console.log(JSON.stringify(map.findEntry(2, 8)));
console.log(JSON.stringify(capture()));
