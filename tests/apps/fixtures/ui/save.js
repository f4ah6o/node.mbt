import { writeFileSync } from 'node:fs';
export default function save(markup) {
  const page = '<!doctype html><html><head><meta charset="utf-8">' +
    '<link rel="stylesheet" href="/assets/client.css"></head><body>' +
    '<main id="app">' + markup + '</main>' +
    '<script defer src="/assets/client.js"></script></body></html>';
  writeFileSync('out/index.html', page);
  console.log(markup);
}
