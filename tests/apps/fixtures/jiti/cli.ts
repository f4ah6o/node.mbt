import label, { total, Unit, type Line } from './math.ts';
const item: Line = { name: 'tea', count: 6, unit: Unit.large };
console.log(JSON.stringify([label, total(item), item.name, process.argv.slice(2)]));
