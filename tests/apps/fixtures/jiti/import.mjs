import { createJiti } from 'jiti';
const jiti = createJiti(import.meta.url, { fsCache: false });
const { default: label, total, Unit } = await jiti.import('./math.ts');
console.log(JSON.stringify([label, total({ count: 3, unit: Unit.large })]));
