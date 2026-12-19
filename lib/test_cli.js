// File isolation uses this executable in fork mode. IPC carries completed
// test records only. Regular stdout and stderr remain application streams.
const { path, fs, child_process: { fork } } = R.builtins;
const core = R.testCore;
const reportType = 'NODE_MBT_TEST_REPORT';
const timer = start => Math.max(0, H.now() - start).toFixed(6).replace(/\.?0+$/, '') || '0';

function invalid(option, value) {
  throw Object.assign(new TypeError('Invalid ' + option + ': ' + value), {code: 'ERR_INVALID_ARG_VALUE'});
}
function parsePattern(value) {
  const parts = /^\/(.*)\/([a-z]*)$/.exec(value);
  return parts ? new RegExp(parts[1], parts[2]) : new RegExp(value);
}
R.testOption = (options, key, arg, parameter) => {
  switch (key) {
    case '--test-isolation':
      options.isolation = parameter(arg);
      if (!['none', 'process'].includes(options.isolation)) invalid(key, options.isolation);
      break;
    case '--test-update-snapshots': options.updateSnapshots = true; break;
    case '--test-only': options.only = true; break;
    case '--test-name-pattern': options.namePatterns.push(parsePattern(parameter(arg))); break;
    case '--test-skip-pattern': options.skipPatterns.push(parsePattern(parameter(arg))); break;
    case '--test-reporter':
      options.reporter = parameter(arg);
      (options.reporters ??= []).push(options.reporter);
      break;
    case '--test-reporter-destination':
      (options.destinations ??= []).push(parameter(arg));
      break;
    case '--test-concurrency':
    case '--test-timeout': {
      const value = Number(parameter(arg));
      if (!Number.isSafeInteger(value) || value < (key === '--test-timeout' ? 0 : 1)) invalid(key, value);
      if (key === '--test-timeout') options.timeout = value;
      else options.concurrency = value;
      break;
    }
    default: return false;
  }
  return true;
};

function snapshot(node) {
  const { name, fullName, status, duration, location, failed, filtered, skipped, expected, todo,
    diagnostics, suite, children, error, testId } = node;
  return { name, fullName, status, duration, location, failed, filtered, skipped, expected, todo,
    diagnostics, suite, testId, tags:node.options?.tags, children:children.map(snapshot), error:error && {
      message:error.message, name:error.name, code:error.code, stack:error.stack,
      failureType:error.failureType
    } };
}

function reporterOptions(options) {
  const names = options.reporters ?? [];
  const destinations = options.destinations ?? [];
  if (names.length !== destinations.length && !(names.length === 1 && !destinations.length)) {
    const text = "The argument '--test-reporter' must match the number of specified " +
      "'--test-reporter-destination'. Received " + R.builtins.util.inspect(names);
    throw Object.assign(new TypeError(text), { code:'ERR_INVALID_ARG_VALUE' });
  }
  options.reports = (names.length ? names : ['spec']).map((name, index) => ({
    name, destination: destinations[index] ?? 'stdout'
  }));
}

R.setupTestFile = options => {
  if (!H.threadId && process.connected && process.env.NODE_TEST_CONTEXT === 'child-node-mbt') {
    options.workerId = Number(process.env.NODE_TEST_WORKER_ID);
    const send = process.send.bind(process);
    R.testReport = (root, stats) => {
      send({cmd:reportType, tree:snapshot(root), stats}, err => {
        if (err) { console.error(err); process.exitCode = 1; }
      });
    };
  } else reporterOptions(options);
  R.testOptions = options;
};

function discover(paths, cwd) {
  const results = new Set();
  const globOptions = {exclude: name => name === 'node_modules'};
  const patterns = paths.length ? paths : ['.'];
  for (const candidate of patterns) {
    const file = path.resolve(cwd, candidate);
    if (H.kind(file) === 2) {
      for (const relative of fs.globSync('**/*', {...globOptions, cwd:file})) {
        if (R.isTestFile(relative) && H.kind(path.resolve(file, relative)) === 1)
          results.add(path.resolve(file, relative));
      }
    } else if (H.kind(file) === 1) results.add(file);
    else if (/[*?([{}]/.test(candidate)) {
      for (const match of fs.globSync(candidate, {...globOptions, cwd})) {
        const full = path.resolve(cwd, match);
        if (H.kind(full) === 1) results.add(full);
      }
    }
  }
  return [...results].sort();
}
R.discoverTests = discover;
function runFile(file, id, options) {
  const start = H.now();
  const execArgv = [...(options.execArgv ?? [])];
  if (options.only) execArgv.push('--test-only');
  if (options.updateSnapshots) execArgv.push('--test-update-snapshots');
  if (options.timeout !== undefined && Number.isFinite(options.timeout))
    execArgv.push('--test-timeout=' + options.timeout);
  for (const item of options.namePatterns ?? []) execArgv.push('--test-name-pattern=' + item);
  for (const item of options.skipPatterns ?? []) execArgv.push('--test-skip-pattern=' + item);
  const env = {...process.env, NODE_TEST_CONTEXT:'child-node-mbt', NODE_TEST_WORKER_ID:String(id)};
  return new Promise((resolve, reject) => {
    const cp = fork(file, options.argv ?? [], {silent:true, cwd:options.cwd, env, execArgv});
    const stdout = [], stderr = [];
    let report;
    cp.on('error', reject);
    cp.stdin.end();
    cp.stdout.on('data', data => stdout.push(data));
    cp.stderr.on('data', data => stderr.push(data));
    cp.on('internalMessage', message => {
      if (message.cmd === reportType) report = message;
    });
    cp.on('close', (code, signal) => {
      const failed = code !== 0 || signal !== null;
      const output = {file, stdout:Buffer.concat(stdout).toString(), stderr:Buffer.concat(stderr).toString()};
      const stats = report?.stats ?? [0, 0, 0, 0, 0, 0, 0];
      const children = report?.tree.children ?? [];
      if (!report || (failed && !stats[3] && !stats[4])) {
        // A file may be a plain assertion script. Its own exit is the result.
        const name = path.relative(options.cwd ?? process.cwd(), file);
        const status = core.outcome(!failed, false, false, false, false);
        core.record(stats, false, status);
        children.push({name, fullName:name, status, failed, duration:timer(start),
          location:{scriptName:file, lineNumber:1, columnNumber:1},
          error:failed ? Object.assign(new Error('test failed'), {code:'ERR_TEST_FAILURE',
            exitCode:code, signal, failureType:'testCodeFailure'}) : undefined,
          children:[], diagnostics:[]});
      }
      resolve({file, children, output, stats, failed, duration:timer(start)});
    });
  });
}

R.runTestFiles = async (files, options = {}) => {
  const start = H.now();
  const automatic = Math.max(1, R.builtins.os.availableParallelism() - 1);
  const limit = options.concurrency === true ? files.length :
    options.concurrency === false ? 1 : options.concurrency ?? automatic;
  const queue = core.create(Math.min(limit, 0x7fffffff));
  const results = [];
  for (const _ of files) core.register(queue);
  async function worker(id) {
    for (;;) {
      const index = core.take(queue);
      if (index < 0) return;
      try { results[index] = await runFile(files[index], id, options); }
      finally { core.complete(queue); }
    }
  }
  await Promise.all(Array.from({length:Math.min(files.length, limit)}, (_, i) => worker(i + 1)));
  const stats = [0, 0, 0, 0, 0, 0, 0];
  const children = [], outputs = [];
  for (const result of results) {
    for (let i = 0; i < stats.length; i++) stats[i] += result.stats[i];
    children.push(...result.children);
    outputs.push(result.output);
  }
  return {tree:{children, duration:timer(start)}, stats, failed:results.some(r => r.failed), outputs,
    fileReports: results};
};

async function loadReporters(options) {
  for (const report of options.reports) {
    const { name } = report;
    if (['spec', 'dot', 'tap'].includes(name) || report.implementation) continue;
    const builtin = R.builtins['test/reporters'];
    let implementation;
    if (name === 'junit') implementation = builtin.junit;
    else if (name === 'lcov') implementation = new builtin.lcov();
    else {
      const specifier = R.esmResolve(name, path.resolve(options.cwd ?? process.cwd(), '[test-reporter]'));
      const namespace = await H.importEntry(specifier);
      implementation = namespace.default;
    }
    if (typeof implementation !== 'function' &&
        !(implementation?.writable && typeof implementation?.[Symbol.asyncIterator] === 'function')) {
      throw R.invalidArgType('reporter', 'function', implementation);
    }
    report.implementation = implementation;
  }
}

function reportDestination(destination) {
  if (destination === 'stdout') return process.stdout;
  if (destination === 'stderr') return process.stderr;
  const fd = fs.openSync(destination, 'w');
  return {
    write(chunk) {
      const bytes = Buffer.from(chunk);
      for (let offset = 0; offset < bytes.length;) {
        const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
        if (!written) throw new Error('Could not write test report to ' + destination);
        offset += written;
      }
    },
    close() { fs.closeSync(fd); }
  };
}
function reporterFailure(error) {
  process.exitCode = 7;
  console.error(error);
}
R.writeTestReports = async (result, options) => {
  try {
    if (!options.reports) reporterOptions(options);
    await loadReporters(options);
    for (const { name, destination, implementation } of options.reports) {
      const output = reportDestination(destination);
      try {
        if (!implementation) {
          if (name !== 'dot') {
            for (const data of result.outputs) {
              if (data.stdout) output.write(data.stdout);
              if (data.stderr) (output === process.stdout ? process.stderr : output).write(data.stderr);
            }
          }
          const lines = R.testRender(result.tree, name, result.stats);
          if (lines.length) output.write(lines.join('\n') + '\n');
        } else {
          const events = R.testEvents(result);
          const chunks = typeof implementation === 'function' ?
            implementation(events) : events.pipe(implementation);
          for await (const chunk of chunks) output.write(chunk);
        }
      } finally {
        if (output !== process.stdout && output !== process.stderr) output.close();
      }
    }
  } catch (error) { reporterFailure(error); }
};

R.testCLI = (args, options) => {
  reporterOptions(options);
  const files = discover(args, process.cwd());
  if (args.length && !files.length && !args.some(name => /[*?([{}]/.test(name))) {
    console.error("Could not find '" + args.join(', ') + "'");
    process.exitCode = 1;
    return;
  }
  const execute = options.isolation === 'none' ? R.runTestFilesInProcess : R.runTestFiles;
  loadReporters(options).then(() => execute(files, options, true)).then(result => {
    if (result.failed) process.exitCode = 1;
    return R.writeTestReports(result, options);
  }).catch(reporterFailure);
};
