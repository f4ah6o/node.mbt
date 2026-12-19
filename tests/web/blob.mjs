const ref = URL.createObjectURL(new Blob(['abcdef'], { type: 'text/plain' }));
try {
  for (const range of [null, 'bytes=1-2', 'bytes=-3', 'bytes=2-']) {
    const response = await fetch(ref, range ? { headers: { range } } : {});
    console.log(JSON.stringify([response.status, response.statusText, [...response.headers], await response.text()]));
  }
} finally {
  URL.revokeObjectURL(ref);
}
try { await fetch(ref); } catch (error) { console.log(error.name); }
