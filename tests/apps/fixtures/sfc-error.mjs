const framework = process.argv[2];
if (framework === 'vue') {
  const { parse } = await import('@vue/compiler-sfc');
  const { errors } = parse('<template><div></p></template>');
  for (const error of errors) console.log(error.code, error.message, error.loc.start.offset);
} else {
  const { compile } = await import('svelte/compiler');
  try { compile('<p>{missing</p>', { filename: 'Bad.svelte', generate: 'server' }); }
  catch (error) { console.log(error.code, error.position.join(',')); }
}
