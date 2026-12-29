const files = new Map([
  ['asset:calculation', ['module', 'export default (w, h) => w * h;']],
  ['asset:settings', ['text', 'name: 本棚\nwidth: 9\nheight: 5\n']],
  ['asset:script', ['text', 'width * height;']],
]);
export function load(url, context, next) {
  if (!files.has(url)) return next(url, context);
  const [format, source] = files.get(url);
  const data = new TextEncoder().encode(source);
  if (format === 'module') {
    const buffer = new SharedArrayBuffer(data.length);
    new Uint8Array(buffer).set(data);
    return { shortCircuit: true, format, source: buffer };
  }
  const view = new Uint8Array(data.length + 4);
  view.set(data, 2);
  return { shortCircuit: true, format, source: new DataView(view.buffer, 2, data.length) };
}
