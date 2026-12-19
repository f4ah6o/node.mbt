'use strict';

const { HTTPParser: Parser, methods } = require('node:_http_common');
function parse(type, pieces, limit, action) {
  const parser = new Parser();
  parser.initialize(type, {});
  let limitReads = 0;
  Object.defineProperty(parser, 'maxHeaderPairs', { get() { ++limitReads; return limit; } });
  const events = [];
  parser[Parser.kOnMessageBegin] = function () { events.push(['begin', this === parser]); };
  parser[Parser.kOnHeaders] = (headers, url) => events.push(['fields', headers.length, url]);
  parser[Parser.kOnHeadersComplete] = function (major, minor, headers, method, url, status, reason, upgrade, keep) {
    events.push(['head', major, minor, headers?.length, methods[method], url, status, reason, upgrade, keep,
      this.getCurrentBuffer().length]);
    return action;
  };
  parser[Parser.kOnBody] = bytes => events.push(['body', bytes.toString('hex')]);
  parser[Parser.kOnMessageComplete] = () => events.push(['end']);
  for (const piece of pieces) {
    const input = Buffer.from(piece, 'latin1');
    const result = parser.execute(input);
    if (typeof result === 'number') events.push(['consumed', result, input.length]);
    else events.push(['error', result.code, result.bytesParsed, result.reason]);
  }
  events.push(['finish', parser.finish()?.code, parser.getCurrentBuffer().length, limitReads]);
  parser.close();
  console.log(JSON.stringify(events));
}

module.exports = function () {
  parse(Parser.REQUEST, [
    'POST /upload HTTP/1.1\r\nTransfer-Enco',
    'ding: chunked\r\n\r\n1\r\na\r\n2\r\n\x00\xff\r\n0\r\nX-Sum: ok\r\n\r\nGET /second HTTP/1.1\r\n\r\n',
  ]);
  parse(Parser.REQUEST, ['GET /multi HTTP/1.1\r\n' + 'X-Item: value\r\n'.repeat(67) + '\r\n']);
  parse(Parser.REQUEST, ['GET /limit HTTP/1.1\r\nA: first\r\nB: second\r\n\r\n'], 2);
  parse(Parser.REQUEST, ['POST /pending HTTP/1.1\r\nContent-Length: 10\r\n\r\nabc']);
  parse(Parser.REQUEST, ['GET /chat HTTP/1.1\r\nConnection: upgrade\r\nUpgrade: local\r\n\r\nextra'], 0, 2);
  parse(Parser.RESPONSE, ['HTTP/1.0 200 OK\r\n\r\nfin']);
  parse(Parser.RESPONSE, ['HTTP/1.1 200 OK\r\nContent-Length: 123\r\n\r\n'], 0, 1);
};
