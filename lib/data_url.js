// Decode the serialized URL once for fetch, module loading and workers.
// Keep the query in the data. A fragment never contributes to the body.
function decodeDataURL(href) {
  const hash = href.indexOf('#');
  const input = href.slice(5, hash < 0 ? undefined : hash);
  const comma = input.indexOf(',');
  if (comma < 0) return;
  let type = input.slice(0, comma).replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
  let body = R.utilsCore.unescape(input.slice(comma + 1), false, true);
  const base64 = /; *base64$/i;
  if (base64.test(type)) {
    type = type.replace(base64, '');
    // Forgiving base64 accepts unpadded input and ASCII whitespace, but
    // not extra padding, the URL-safe alphabet, or a one-character tail.
    let encoded = Buffer.from(body).toString('latin1').replace(/[\t\n\f\r ]/g, '');
    if (encoded.length % 4 === 0) encoded = encoded.replace(/={1,2}$/, '');
    if (encoded.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(encoded)) return;
    body = new Uint8Array(Buffer.from(encoded, 'base64'));
  }
  return { type, body };
}
function dataURLProcessor(url) {
  const result = decodeDataURL(url.href);
  if (!result) return 'failure';
  const { type, body } = result;
  const { MIMEType } = R.builtins.util;
  const mimeType = MIMEType.parse(type.startsWith(';') ? 'text/plain' + type : type) ||
    new MIMEType('text/plain;charset=US-ASCII');
  return { mimeType, body };
}
R.decodeDataURL = decodeDataURL;
R.dataURLProcessor = dataURLProcessor;
