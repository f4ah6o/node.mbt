'use strict';
const cp = require('node:child_process');
const dc = require('node:diagnostics_channel');
const created = new Set();
const events = [];
dc.subscribe('child_process', ({ process: child }) => {
  created.add(child);
  events.push(['created', child instanceof cp.ChildProcess, child.pid === undefined]);
});
dc.tracingChannel('child_process.spawn').subscribe({
  start({ process: child, options }) {
    events.push(['start', created.has(child), child.pid === undefined,
      Object.getPrototypeOf(options) === null,
      options.file === child.spawnfile, options.args === child.spawnargs,
      options.envPairs.includes('TRACE_SAMPLE=dummy'), options.detached,
      options.stdio.map(({ type, fd, readable, writable }) => [type, fd, readable, writable])]);
  },
  end({ process: child }) {
    events.push(['end', created.has(child), child.pid === undefined]);
  },
  error({ process: child, error }) {
    events.push(['error', created.has(child), error.code, error.errno, error.syscall,
      error.message, Object.keys(error)]);
  },
});
new cp.ChildProcess();
const env = { TRACE_SAMPLE: 'dummy' };
const sync = cp.spawnSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', env });
const child = cp.spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', env });
child.once('close', (code) => {
  const failure = cp.spawn('./never-created', { stdio: ['pipe', 'ignore', 2], env });
  failure.once('error', (error) => {
    console.log(sync.status, code, error.code, error.syscall, JSON.stringify(events));
  });
});
