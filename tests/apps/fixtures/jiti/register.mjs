import loaded from './math.ts';
const { default: label, total, Unit } = loaded;
const again = await import('./math.ts');
console.log(JSON.stringify([label, total({ count: 6, unit: Unit.large }), again.default === loaded]));
