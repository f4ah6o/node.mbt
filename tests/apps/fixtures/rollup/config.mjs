export default {
  input: 'rollup/single.mjs',
  output: { file: 'out/app.cjs', format: 'cjs', sourcemap: true },
  plugins: [{
    name: 'calculation',
    resolveId(source) {
      if (source === 'virtual:rate') return '\0rate';
    },
    load(id) {
      if (id === '\0rate') return 'export default 7;';
    },
  }],
};
