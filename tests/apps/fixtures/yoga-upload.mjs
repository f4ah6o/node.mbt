export function attachment() {
  const form = new FormData();
  form.append('operations', JSON.stringify({
    query: 'mutation Upload($file: Upload!) { attachment(file: $file) }',
    variables: { file: null },
  }));
  form.append('map', JSON.stringify({ 0: ['variables.file'] }));
  form.append('0', new Blob([Uint8Array.of(255, 0, 1, 2)], { type: 'application/octet-stream' }), 'demo.bin');
  return form;
}
