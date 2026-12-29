'use strict';
const { describe, it, before } = require('node:test');
describe('optional', { todo: 'later' }, () => {
  it('simple', () => { throw Error('expected'); });
  it('explicit', { todo: false }, () => {});
  describe('inner', () => {
    it('nested', () => {});
    it('label', { todo: 'other' }, () => {});
  });
});
describe('pending', { todo: true }, () => {
  before(() => { throw Error('before'); });
  it('cancelled', () => { throw Error('not reached'); });
});
