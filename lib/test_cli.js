// File isolation uses this executable in fork mode. The IPC channel carries
// test events and a final tree. stdout and stderr remain application streams.
const { path, fs, child_process: { fork } } = R.builtins;
const core = R.testCore;
const reportType = 'NODE_MBT_TEST_REPORT';
const eventType = 'NODE_MBT_TEST_EVENT';
const debug = R.builtins.util.debuglog('test_runner');
const timer = start => Math.max(0, H.now() - start).toFixed(6).replace(/\.?0+$/, '') || '0';

function invalid(option, value) {
  throw Object.assign(new TypeError('Invalid ' + option + ': ' + value), {code: 'ERR_INVALID_ARG_VALUE'});
}
R.testOption = (options, key, arg, parameter) => {
  switch (key) {
    case '--test-isolation':
      options.isolation = parameter(arg);
      if (!['none', 'process'].includes(options.isolation)) invalid(key, options.isolation);
      break;
    case '--test-update-snapshots': options.updateSnapshots = true; break;
    case '--test-only': options.only = true; break;
    case '--test-forbid-only': options.forbidOnly = true; break;
    case '--no-test-forbid-only': options.forbidOnly = false; break;
    case '--test-force-exit': options.forceExit = true; break;
    case '--no-test-force-exit': options.forceExit = false; break;
    case '--test-global-setup': options.globalSetupPath = parameter(arg); break;
    case '--test-randomize': options.randomize = true; break;
    case '--no-test-randomize': options.randomize = false; break;
    case '--test-random-seed': options.randomSeed = Number(parameter(arg)); break;
    case '--test-shard': {
      const value = parameter(arg);
      const parts = /^(\d+)\/(\d+)$/.exec(value);
      if (!parts) throw R.codedError(new TypeError(
        "The argument '--test-shard' must be in the form of <index>/<total>. Received " +
          R.builtins.util.inspect(value)), 'ERR_INVALID_ARG_VALUE');
      options.shard = { index: Number(parts[1]), total: Number(parts[2]) };
      break;
    }
    case '--test-rerun-failures': options.rerunFailuresFilePath = parameter(arg); break;
    case '--watch': options.watch = true; break;
    case '--test-name-pattern': options.namePatterns.push(R.testUtils.convertStringToRegExp(parameter(arg), key)); break;
    case '--test-skip-pattern': options.skipPatterns.push(R.testUtils.convertStringToRegExp(parameter(arg), key)); break;
    case '--experimental-test-tag-filter': {
      const expression = parameter(arg);
      if (expression === '') {
        console.error('node-mbt: ' + arg + ' requires an argument');
        process.exit(9);
      }
      (options.tagFilterText ??= []).push(expression);
      break;
    }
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

// Load the hook module in the coordinator. The file worker processes
// inherit setup effects and must never run these hooks a second time.
R.globalTestSetup = async options => {
  if (options.globalSetupPath == null) return;
  const input = String(options.globalSetupPath);
  const filename = input.startsWith('file:') ? R.builtins.url.fileURLToPath(input) :
    path.resolve(options.cwd ?? process.cwd(), input);
  const namespace = await H.importEntry(filename);
  const setup = namespace.globalSetup ?? namespace.default?.globalSetup;
  const teardown = namespace.globalTeardown ?? namespace.default?.globalTeardown;
  if (typeof setup === 'function') await setup();
  if (typeof teardown === 'function') return teardown;
};

function snapshot(node) {
  const { name, fullName, status, duration, location, failed, filtered, skipped, expected, todo,
    diagnostics, suite, children, error, testId, logs, drawNumber, attempt, passedAttempt, historyKey } = node;
  return { name, fullName, status, duration, location, failed, filtered, skipped, expected, todo,
    diagnostics, suite, testId, logs, drawNumber, attempt, passedAttempt, historyKey,
    tags:node.options?.tags, children:children.map(snapshot), error:snapshotError(error) };
}
function snapshotError(error) {
  if (!error) return;
  return { message:error.message, name:error.name, code:error.code, stack:error.stack,
    cause:error.cause, failureType:error.failureType };
}
function restoreError(item) {
  const error = new Error(item.message);
  if (item.name) error.name = item.name;
  if (item.stack) error.stack = item.stack;
  for (const field of ['code', 'cause', 'failureType']) {
    if (item[field] !== undefined) error[field] = item[field];
  }
  return error;
}
function restoreErrors(node) {
  if (node.error) node.error = restoreError(node.error);
  for (const child of node.children) restoreErrors(child);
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
  R.configureTestOrder(options, true);
  R.configureTagFilters(options, options.tagFilterText, '--experimental-test-tag-filter');
  const live = process.env.NODE_TEST_CONTEXT === 'child-node-mbt-live';
  if (!H.threadId && process.connected && (live || process.env.NODE_TEST_CONTEXT === 'child-node-mbt')) {
    options.workerId = Number(process.env.NODE_TEST_WORKER_ID);
    const send = process.send.bind(process);
    if (live) {
      process.env.NODE_TEST_CONTEXT = 'child-node-mbt';
      R.testFileEvent = (type, data) => {
        if (data.details?.error) {
          data = { ...data, details: { ...data.details, error: snapshotError(data.details.error) } };
        }
        send({ cmd: eventType, type, data });
      };
    }
    R.testReport = (root, stats) => new Promise((resolve, reject) => {
      send({cmd:reportType, tree:snapshot(root), stats}, err => {
        if (err) reject(err);
        else resolve();
      });
    });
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
function runFile(file, id, options, events, control) {
  const start = H.now();
  const execArgv = [...(options.execArgv ?? [])];
  if (options.only) execArgv.push('--test-only');
  if (options.forbidOnly != null) execArgv.push(options.forbidOnly ? '--test-forbid-only' : '--no-test-forbid-only');
  if (options.forceExit) execArgv.push('--test-force-exit');
  if (options.randomize) execArgv.push('--test-random-seed=' + options.randomSeed);
  if (options.updateSnapshots) execArgv.push('--test-update-snapshots');
  if (options.rerunFailuresFilePath) execArgv.push('--test-rerun-failures=' + options.rerunFailuresFilePath);
  if (options.timeout !== undefined && Number.isFinite(options.timeout))
    execArgv.push('--test-timeout=' + options.timeout);
  for (const item of options.namePatterns ?? []) execArgv.push('--test-name-pattern=' + item);
  for (const item of options.skipPatterns ?? []) execArgv.push('--test-skip-pattern=' + item);
  for (const item of options.tagFilterText ?? []) execArgv.push('--experimental-test-tag-filter=' + item);
  const env = { ...(options.env ?? process.env), NODE_TEST_WORKER_ID: String(id),
    NODE_TEST_CONTEXT: events ? 'child-node-mbt-live' : 'child-node-mbt' };
  return new Promise((resolve, reject) => {
    const cp = fork(file, options.argv ?? [], {
      silent:true, cwd:options.cwd, env, execArgv, serialization:'advanced'
    });
    control.active.set(cp, events);
    const stdout = [], stderr = [];
    let report;
    cp.on('error', reject);
    cp.stdin.end();
    if (events) {
      cp.stdout.setEncoding('utf8').on('data', data => {
        if (!control.interrupted) events.output('stdout', data);
      });
      // stderr is line-oriented, including a final unterminated line.
      const errors = R.builtins.readline.createInterface({ input: cp.stderr, crlfDelay: Infinity });
      errors.on('line', line => {
        if (!control.interrupted) events.output('stderr', line + '\n');
      });
    } else {
      cp.stdout.on('data', data => stdout.push(data));
      cp.stderr.on('data', data => stderr.push(data));
    }
    cp.on('internalMessage', message => {
      if (message.cmd === reportType) report = message;
      else if (message.cmd === eventType && events && !control.interrupted) events.receive(message.type, message.data);
    });
    cp.on('close', (code, signal) => {
      control.active.delete(cp);
      const failed = code !== 0 || signal !== null;
      const output = {file, stdout:Buffer.concat(stdout).toString(), stderr:Buffer.concat(stderr).toString()};
      const stats = report?.stats.slice() ?? [0, 0, 0, 0, 0, 0, 0];
      const children = report?.tree.children ?? [];
      let fileResult;
      if (report) restoreErrors(report.tree);
      if (!report || (failed && !stats[3] && !stats[4]) ||
          (events && !children.some(t => t.status && !t.filtered))) {
        // A file may be a plain assertion script. Its own exit is the result.
        const name = path.relative(options.cwd ?? process.cwd(), file);
        const status = core.outcome(!failed, false, false, false, false);
        core.record(stats, false, status);
        fileResult = {name, fullName:name, status, failed, duration:timer(start),
          location:{scriptName:file, lineNumber:1, columnNumber:1},
          error:failed ? Object.assign(new Error('test failed'), {code:'ERR_TEST_FAILURE',
            exitCode:code, signal, failureType:'testCodeFailure'}) : undefined,
          children:[], diagnostics:[]};
        // Report a completed test's late activity before the file's
        // failure record, leaving its original successful result intact.
        if (report?.tree.diagnostics?.length) {
          fileResult.fileDiagnostics = report.tree.diagnostics;
          report.tree.diagnostics = [];
        }
        children.push(fileResult);
      }
      resolve({file, code, signal, fileResult, childStats:report?.stats, children, output, stats, failed, duration:timer(start), hasTestReport:!!report,
        diagnostics:report?.tree.diagnostics ?? []});
    });
  });
}

// Child tasks have separate test IDs. Their scheduling, log and completion
// events must reach the coordinator even when an earlier file is still
// executing. Only published results wait for the file's declaration slot.
function fileEvents(stream, files) {
  let first = 0;
  let number = 0;
  const entries = files.map((name, index) => {
    const file = path.resolve(name);
    const data = {
      name, nesting: 0, file, line: 1,
      column: 1, testId: index + 1, parentId: 0, tags: []
    };
    const pending = [];
    let enqueued = false;
    // On abort the child may not reach its final report. Retain counts for
    // results that already reached this end of the IPC channel.
    const completed = [];
    const subtotals = [0, 0, 0, 0, 0, 0, 0];
    function enqueue() {
      if (enqueued) return;
      enqueued = true;
      stream.report('test:enqueue', { ...data, type: 'test' });
    }
    function publish(type, message) {
      if ((type === 'test:pass' || type === 'test:fail') && !message.nesting) {
        message.testNumber = ++number;
      }
      stream.report(type, message);
    }
    function ordered(type, value) {
      if (index === first) publish(type, value);
      else pending.push({ type, value });
    }
    return {
      enqueue,
      location: { name, nesting: 0, file, line: 1, column: 1 },
      dequeue() {
        enqueue();
        stream.report('test:dequeue', { ...data, type: 'test' });
      },
      output(type, message) {
        ordered('test:' + type, { file: name, message, entryFile: file });
      },
      receive(type, message) {
        message.entryFile = file;
        if (message.details?.error) message.details.error = restoreError(message.details.error);
        if (type === 'test:pass' || type === 'test:fail') {
          const cancelled = ['testAborted', 'cancelledByParent', 'testTimeoutFailure']
            .includes(message.details?.error?.failureType);
          const status = core.outcome(type === 'test:pass', !!message.skip, !!message.todo, false, cancelled);
          core.record(subtotals, message.details.type === 'suite', status);
          if (!message.nesting) completed.push({ name: message.name, status, children: [] });
        }
        switch (type) {
          case 'test:enqueue':
          case 'test:dequeue':
          case 'test:complete':
          case 'test:log':
            stream.report(type, message);
            break;
          default:
            ordered(type, message);
        }
      },
      flush() {
        for (const { type, value } of pending) publish(type, value);
        pending.length = 0;
      },
      cancel(reason) {
        let error = reason;
        try { error.failureType = 'testAborted'; }
        catch {
          error = Object.assign(new Error(String(reason), { cause: reason }),
            { code: 'ERR_TEST_FAILURE', failureType: 'testAborted' });
        }
        const status = core.outcome(false, false, false, false, true);
        const fileResult = { name, fullName: name, failed: true, duration: '0',
          status, error, children: [], diagnostics: [] };
        core.record(subtotals, false, status);
        return { file, failed: true, fileResult, children: [...completed, fileResult],
          stats: subtotals, duration: '0', diagnostics: [], output: { file, stdout: '', stderr: '' } };
      },
      close(result) {
        const { failed, childStats, duration, children, fileResult } = result;
        if (result.hasTestReport) {
          for (const message of fileResult?.fileDiagnostics ?? []) {
            ordered('test:diagnostic', { nesting: 0, message, level: 'info', entryFile: file });
          }
          const top = children.filter(child => child !== fileResult && !child.filtered && child.status);
          if (!top.length) ordered('test:plan', { nesting: 0, count: 0, file: result.file, entryFile: file });
          ordered('test:summary', { file: result.file, entryFile: file, success: !failed,
            counts: R.testCounts(childStats, top.length), duration_ms: Number(duration) });
        }
        const details = { type: 'test', duration_ms: Number(duration) };
        if (failed) details.error = fileResult?.error ?? Object.assign(new Error('test failed'), {
          code: 'ERR_TEST_FAILURE', exitCode: result.code, signal: result.signal, failureType: 'subtestsFailed'
        });
        stream.report('test:complete', { ...data, testNumber: index + 1, details: { ...details, passed: !failed } });
        if (fileResult) {
          ordered('test:start', { ...data });
          ordered(failed ? 'test:fail' : 'test:pass', { ...data, details });
        }
        this.closed = true;
        while (entries[first]?.closed) {
          first++;
          entries[first]?.flush();
        }
      }
    };
  });
  return entries;
}

R.runTestFiles = async (files, options = {}, cli = false, stream) => {
  const start = H.now();
  const history = R.readTestHistory(options);
  const automatic = Math.max(1, R.builtins.os.availableParallelism() - 1);
  const limit = options.concurrency === true ? files.length :
    options.concurrency === false ? 1 : options.concurrency ?? automatic;
  const queue = core.create(Math.min(limit, 0x7fffffff));
  const results = [];
  const events = stream && fileEvents(stream,
    cli ? files.map(file => path.relative(process.cwd(), file)) : files);
  const control = { active: new Map(), interrupted: false };
  const signal = options.signal;
  const alreadyAborted = signal?.aborted;
  function stopChildren() {
    for (const child of control.active.keys()) child.kill();
  }
  function interrupt() {
    if (control.interrupted) return;
    control.interrupted = true;
    const tests = [...control.active.values()].map(slot => slot.location);
    if (tests.length) stream.report('test:interrupted', { tests });
    stopChildren();
  }
  for (const _ of files) core.register(queue);
  // A root aborted before registration still counts all cancellations,
  // but closes its event stream during the first file declaration.
  let published = 0;
  async function worker(id) {
    for (;;) {
      if (control.interrupted) return;
      const index = core.take(queue);
      if (index < 0) return;
      const slot = events?.[index];
      try {
        const announce = !alreadyAborted || !published;
        if (announce) {
          published++;
          slot?.dequeue();
        }
        const file = path.resolve(options.cwd ?? process.cwd(), files[index]);
        if (!signal?.aborted) results[index] = await runFile(file, id, options, slot, control);
        if (signal?.aborted) results[index] = slot.cancel(signal.reason);
        if (announce && !control.interrupted) slot?.close(results[index]);
        // A reporter can signal the parent while consuming a file result.
        // Let it do so before a worker takes the next pending file.
        if (cli && stream && !control.interrupted) await new Promise(resolve => setImmediate(resolve));
      } finally { core.complete(queue); }
    }
  }
  if (cli && stream) {
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
  }
  signal?.addEventListener('abort', stopChildren, { once: true });
  try {
    const workers = Array.from({length:Math.min(files.length, limit)}, (_, i) => worker(i + 1));
    if (events && !alreadyAborted) for (const slot of events) slot.enqueue();
    await Promise.all(workers);
  } finally {
    signal?.removeEventListener('abort', stopChildren);
    if (cli && stream) {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    }
  }
  if (control.interrupted) return { interrupted: true, failed: true };
  const stats = [0, 0, 0, 0, 0, 0, 0];
  const children = [], outputs = [];
  for (const result of results) {
    for (let i = 0; i < stats.length; i++) stats[i] += result.stats[i];
    children.push(...result.children);
    outputs.push(result.output);
  }
  const diagnostics = R.testOrderDiagnostic(options).concat(results.flatMap(result => result.diagnostics));
  const tree = {children, diagnostics, duration:timer(start)};
  R.writeTestHistory(history, tree);
  return {tree,
    stats, failed:results.some(r => r.failed), outputs,
    fileReports: results, liveStream: stream, planSize: alreadyAborted ? published : undefined};
};

async function loadReporters(options) {
  for (const report of options.reports) {
    const { name } = report;
    if ((options.reports.length === 1 && ['spec', 'dot', 'tap'].includes(name)) || report.implementation) continue;
    const builtin = R.builtins['test/reporters'];
    let implementation;
    if (['junit', 'tap', 'dot'].includes(name)) implementation = builtin[name];
    else if (['lcov', 'spec'].includes(name)) implementation = new builtin[name]();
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
const reporterErrors = new WeakMap();
function pipeReport(events, implementation, output) {
  const chunks = R.builtins.stream.compose(events, implementation);
  // Write each chunk as soon as it arrives. Reading with next() after a
  // reporter throws can discard an earlier, already yielded chunk.
  return new Promise((resolve, reject) => {
    function onError(error) {
      if (error instanceof Error) {
        const origin = { name: `Emitted 'error' event on ${chunks.constructor.name} instance at:` };
        Error.captureStackTrace(origin, onError);
        reporterErrors.set(error, origin.stack);
      }
      reject(error);
    }
    chunks.once('error', onError);
    chunks.once('close', resolve);
    chunks.on('data', chunk => {
      try { output.write(chunk); }
      catch (error) { chunks.destroy(error); }
    });
  });
}
function reporterFailure(error) {
  process.exitCode = 7;
  console.error(error);
  const origin = reporterErrors.get(error);
  if (origin) {
    console.error(origin);
    // A failed reporter cannot handle later uncaught exceptions or test
    // events. Its output has already been written synchronously above.
    process.exit(7);
  }
}
R.writeTestReports = async (result, options) => {
  try {
    if (!options.reports) reporterOptions(options);
    await loadReporters(options);
    const events = options.reports.some(report => report.implementation) ? R.testEvents(result) : undefined;
    await Promise.all(options.reports.map(async ({ name, destination, implementation }) => {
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
          await pipeReport(events, implementation, output);
        }
      } finally {
        if (output !== process.stdout && output !== process.stderr) output.close();
      }
    }));
  } catch (error) { reporterFailure(error); }
};

// Start each custom reporter before launching children. Separate readable
// queues let reporters consume events at their own pace without stealing
// entries from one another.
function liveReporters(reports) {
  const streams = [];
  const tasks = reports.map(async ({ destination, implementation }) => {
    const events = R.createTestStream();
    streams.push(events);
    const output = reportDestination(destination);
    try { await pipeReport(events, implementation, output); }
    finally {
      if (output !== process.stdout && output !== process.stderr) output.close();
    }
  });
  return {
    report(type, data) { for (const events of streams) events.report(type, data); },
    push(value) { for (const events of streams) events.push(value); },
    done: Promise.all(tasks).catch(reporterFailure)
  };
}

R.testCLI = (args, options) => {
  reporterOptions(options);
  R.configureTestOrder(options, true);
  R.configureTagFilters(options, options.tagFilterText, '--experimental-test-tag-filter');
  if (options.isolation === 'none') options.concurrency = 1;
  if (debug.enabled) {
    debug('test runner configuration: %O', {
      __proto__: null, isTestRunner: true, concurrency: options.concurrency ?? true,
      forceExit: !!options.forceExit, isolation: options.isolation ?? 'process',
      only: !!options.only, forbidOnly: !!options.forbidOnly, timeout: options.timeout ?? Infinity,
      updateSnapshots: !!options.updateSnapshots, reporters: options.reports.map(report => report.name)
    });
  }
  const paths = discover(args, process.cwd());
  if (args.length && !paths.length && !args.some(name => /[*?([{}]/.test(name))) {
    console.error("Could not find '" + args.join(', ') + "'");
    process.exitCode = 1;
    return;
  }
  const files = R.selectTestFiles(paths, options);
  const execute = options.isolation === 'none' ? R.runTestFilesInProcess : R.runTestFiles;
  loadReporters(options).then(async () => {
    if (options.isolation !== 'none' && options.preloads?.length) {
      const Module = R.builtins.module;
      const preload = new Module(path.resolve('internal-preload'));
      preload.id = 'internal/preload';
      for (const name of options.preloads) Module._load(name, preload);
    }
    const teardown = await R.globalTestSetup(options);
    try {
      const live = options.isolation !== 'none' && options.reports.every(report => report.implementation) ?
        liveReporters(options.reports) : undefined;
      let result;
      try {
        result = await execute(files, options, true, live);
        if (result.failed && !process.exitCode) process.exitCode = 1;
        if (!live) await R.writeTestReports(result, options);
        else if (!result.interrupted) R.finishTestStream(live, result);
      } finally {
        if (live) {
          if (!result || result.interrupted) live.push(null);
          await live.done;
        }
      }
    } finally {
      if (teardown) await teardown();
    }
    if (options.forceExit) process.exit();
  }).catch(reporterFailure);
};
