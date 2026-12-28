'use strict';
const { ChildProcess, spawn } = require('node:child_process');

async function launch(file, args) {
  await new Promise(resolve => {
    const child = new ChildProcess();
    const events = [];
    const options = { file, args, envPairs: ['CHILD_FIXTURE=a=b'], stdio: 'pipe' };
    const rc = child.spawn(options);
    const initial = [rc, child.pid > 0, child.exitCode, child.timedOut, child.spawnargs === args,
      child.spawnargs, options.stdio.map(x => x.type)];
    let stdout = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.on('error', err => events.push(['error', err.code, err.spawnargs, child.exitCode]));
    child.on('spawn', () => events.push('spawn'));
    child.on('exit', (code, signal) => events.push(['exit', code, signal]));
    child.on('close', (code, signal) => {
      events.push(['close', code, signal]);
      console.log(JSON.stringify([initial, stdout, events, child.timedOut]));
      resolve();
    });
  });
}

(async () => {
  await launch(process.execPath, ['synthetic-argv0', '-e',
    'console.log(process.argv0, process.env.CHILD_FIXTURE)']);
  await launch('./does-not-exist', ['zero', 'a', 'b']);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'],
    { stdio: 'ignore', timeout: 150, killSignal: 'sigterm' });
  console.log('started', child.timedOut, child.killed);
  child.on('exit', (code, signal) => console.log('exit', code, signal, child.timedOut, child.killed));
  child.on('close', (code, signal) => console.log('close', code, signal, child.timedOut, child.killed));
})().catch(err => { console.error(err); process.exitCode = 1; });
