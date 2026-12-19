// QuickJS 2026-06-04 can return a signed limb from asUintN for a width
// divisible by 64 or a negative operand narrower than the requested width.
// Delegate both validation and ToBigInt to the intrinsic exactly once.
if (BigInt.asUintN(64, -1n) < 0n) {
  const intrinsic = BigInt.asUintN;
  const truncate = Math.trunc;
  const toBigInt = BigInt;
  BigInt.asUintN = {
    asUintN(bits, value) {
      const width = +bits;
      const result = intrinsic(width, value);
      return result < 0n ? result + (1n << toBigInt(truncate(width))) : result;
    }
  }.asUintN;
}
