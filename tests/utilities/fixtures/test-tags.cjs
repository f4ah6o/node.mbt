'use strict';
const { describe, it } = require('node:test');
describe('storage', { tags: ['Local'] }, () => {
  it('include', { tags: ['http.db'] }, () => {});
  it('negative', { tags: ['HTTP.db', 'slow'] }, () => {});
  it('skip pattern', { tags: ['http.cache'] }, () => {});
  it('literal dot', { tags: ['httpXdb'] }, () => {});
});
describe('library', () => {
  it('Unicode', { tags: ['İstanbul'] }, () => {});
  it('other', () => {});
});
it('root', { tags: ['fast'] }, () => {});
