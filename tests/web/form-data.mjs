const form = new FormData();
form.append('a', 'one');
form.append('b', 'two');
form.append('a', 'three');
form.append('c', 0);
console.log(JSON.stringify([form.getAll('a'), form.get('z'), form.has('b'), [...form]]));
form.set('a', 'replacement');
form.delete('c');
const file = new File([Uint8Array.of(0, 255)], 'sample.bin', { type: 'APPLICATION/octet-STREAM' });
form.append('doc', file);
form.set('other', file, 'other.bin');
console.log(JSON.stringify([[...form.keys()], form.get('doc') === file,
  form.get('other').name, form.get('other').type, [...await form.get('other').bytes()]]));
const request = new Request('http://127.0.0.1/form', {
  method: 'POST', body: new URLSearchParams([['q', 'a b'], ['q', '日本語']]),
});
console.log(JSON.stringify([request.headers.get('Content-Type'), [...await request.formData()]]));
for (const f of [
  () => form.append('a', 'x', 'file'), () => form.get(),
  () => new FormData(null), () => new Response('text').formData(),
  () => new Response('broken', { headers: { 'content-type': 'multipart/form-data' } }).formData(),
]) {
  try { await f(); console.log('accepted'); } catch (error) { console.log(error.name); }
}
