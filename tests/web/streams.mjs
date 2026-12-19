const stream = new ReadableStream({
  start(controller) {
    const bytes = new TextEncoder().encode('日本語');
    controller.enqueue(bytes.subarray(0, 2));
    controller.enqueue(bytes.subarray(2));
    controller.close();
  },
});
const response = new Response(stream);
const clone = response.clone();
const text = [];
for await (const piece of response.textStream()) text.push(piece);
console.log(JSON.stringify([text.join(''), await clone.text(), response.bodyUsed, clone.bodyUsed]));
const body = new Response('xyz');
const reader = body.body.getReader();
console.log(JSON.stringify([body.body.locked, body.bodyUsed]));
const item = await reader.read();
reader.releaseLock();
console.log(JSON.stringify([new TextDecoder().decode(item.value), body.body.locked, body.bodyUsed]));
try { await body.text(); } catch (error) { console.log(error.name); }
