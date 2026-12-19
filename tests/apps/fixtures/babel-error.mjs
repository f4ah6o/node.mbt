import { transformSync } from '@babel/core';

try {
  transformSync('export const answer = ;', { configFile: false, babelrc: false });
} catch (error) {
  const { name, code, reasonCode, loc } = error;
  console.log(JSON.stringify([name, code, reasonCode, loc.line, loc.column]));
}
