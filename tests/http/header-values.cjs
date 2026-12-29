'use strict';

const http = require('node:http');

function response() {
  return new http.ServerResponse({ method: 'GET' });
}

function observe(id, fn) {
  let record;
  try {
    record = [id, 'ok', fn()];
  } catch (error) {
    record = [id, error.name, error.code, error.message];
  }
  console.log(JSON.stringify(record));
}

module.exports = function headerValues() {
  for (const name of ['getHeader', 'hasHeader', 'removeHeader', 'appendHeader', 'setHeader']) {
    for (const value of [null, undefined, 9, true, {}, [1, 2]]) {
      observe(name, () => { response()[name](value, 'one'); });
    }
  }
  for (const status of [null, {}, [], [400], [1, 2], 1, 'invalid', true, undefined,
                        Symbol('bad'), 401.5, '404', 1n, NaN]) {
    observe('status', () => {
      const res = response();
      res.writeHead(status);
      return res.statusCode;
    });
  }

  const iterable = {
    keys() {},
    get() {},
    *[Symbol.iterator]() {
      yield { 0: 'set-cookie', 1: ['id=one', 'mode=two'] };
      yield ['x-other', '1'];
      yield ['set-cookie', 'path=three'];
    },
  };
  for (const headers of [
    null, undefined, false, 4, {}, [], ['a', 'b'], 'text', { entries() { return []; } }, iterable,
    new Map([['Set-Cookie', 'a']]), new Map([['set-cookie', 'a']]), new Map([['set-cookie', []]]),
    new Map([['set-cookie', ['a', 'b']]]), new Map([['Cookie', ['a', 'b']]]),
    new Headers([['Set-Cookie', 'x=1'], ['set-cookie', 'y=2']]),
  ]) {
    observe('setHeaders', () => {
      const res = response();
      const returned = res.setHeaders(headers);
      return [returned === res, res.getRawHeaderNames(), res.getHeaders()];
    });
  }
};
