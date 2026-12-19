import { createRequestHandler } from 'react-router';
import { build } from './application.mjs';
const serve = createRequestHandler(build, 'test');
const url = 'http://127.0.0.1';
for (const [method, path] of [
  ['GET', '/scale/6?by=7'], ['HEAD', '/scale/6?by=7'], ['GET', '/old'],
  ['POST', '/messages'], ['GET', '/scale/invalid'], ['GET', '/missing'],
]) {
  const init = { method };
  if (method === 'POST') {
    init.headers = { 'content-type': 'application/json', origin: url };
    init.body = JSON.stringify({ text: '<分割>', tags: [1, 2, 3] });
  }
  const response = await serve(new Request(url + path, init));
  console.log(JSON.stringify([method, response.status, response.headers.get('location'), await response.text()]));
}
