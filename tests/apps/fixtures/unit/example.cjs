const assert = require("node:assert/strict");
describe("units", () => {
  let n;
  beforeEach(() => { n = 6; });
  it("times", () => assert.equal(n * 7, 42));
  it("later", async () => { await new Promise(setImmediate); assert.equal(n, 6); });
  it.skip("unavailable");
});
