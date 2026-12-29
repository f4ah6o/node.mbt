export enum Unit {
  small = 2,
  large = 7,
}
export type Line = { name: string; count: number; unit: Unit };
export const total = ({ count, unit }: Line): number => count * unit;
export default '計算';
