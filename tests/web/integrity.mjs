import { createHash } from 'node:crypto';
const token = (algorithm, text) => algorithm + '-' + createHash(algorithm).update(text).digest('base64');
const correct = token('sha256', 'abc');
const different = token('sha256', 'different');
for (const integrity of [
  correct,
  different,
  correct + ' ' + different,
  correct + ' ' + token('sha512', 'different'),
  token('sha384', 'abc') + ' ' + different,
  token('sha512', 'abc').replace(/=+$/, ''),
]) {
  try {
    const response = await fetch('data:text/plain,abc', { integrity });
    console.log(response.bodyUsed, await response.clone().text(), await response.text());
  } catch (error) {
    console.log(error.name, error.cause?.message);
  }
}
