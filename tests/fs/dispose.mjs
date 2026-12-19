import fs from 'node:fs';
import { open, mkdtempDisposable, mkstemp, readFile } from 'node:fs/promises';
let dirPath, filePath, retired;
{
  using dir = fs.mkdtempDisposableSync('d.');
  dirPath = dir.path;
  await using scratch = await mkdtempDisposable(dirPath + '/日本語.');
  fs.mkdirSync('other');
  const here = process.cwd();
  process.chdir('other');
  try {
    await scratch.remove();
    await scratch.remove();
    console.log('removed', !fs.existsSync(here + '/' + scratch.path));
  } finally {
    process.chdir(here);
  }
  const temp = await mkstemp(Buffer.from(dirPath + '/f.'), { encoding: 'utf8' });
  await using file = temp.handle;
  filePath = temp.path;
  await file.writeFile('test');
  console.log('path', Buffer.isBuffer(filePath), (await readFile(filePath, 'utf8')));
  retired = file;
}
console.log('closed', retired.fd, fs.existsSync(dirPath), fs.existsSync(filePath));
let count = 0;
{
  await using file = await open('end', 'w+');
  file.on('close', () => ++count);
  await file.writeFile('write something');
  await file.close();
  await file.close();
}
console.log('close events', count);
console.log('done');
