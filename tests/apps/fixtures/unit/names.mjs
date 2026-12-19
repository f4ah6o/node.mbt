import assert from 'node:assert/strict';
describe("names", () => {
  it("unicode", () => assert.equal("日本".length, 2));
});
