// module.register() runs user hooks in a separate engine. The caller's
// synchronous module loader waits only on its private port. Async hooks
// may await timers, filesystem operations and messages in the other loop.
let channel, enqueueRegistration, warned = false;
function request(message, transferList) {
  if (!channel) {
    channel = R.createLoaderChannel(R.loaderHooks.conditions(true));
    H.enableAsyncImport();
  }
  const reply = channel(message, transferList);
  if (reply.unsettled) {
    const error = R.codedError(new Error('Async loader request never settled'),
                               'ERR_ASYNC_LOADER_REQUEST_NEVER_SETTLED');
    const { name: method, key, parentURL, data, format, importAttributes } = message;
    const args = method === 'register' ? [key, parentURL, data] :
      method === 'resolve' ? [key, parentURL, importAttributes] : [key, { format, importAttributes }];
    error.details = { method, args };
    throw error;
  }
  if (reply.exit !== undefined) return process.exit(reply.exit);
  if (reply.failed)
    throw R.restoreWorkerFailure(R.builtins.v8.deserialize(reply.failure));
  return reply.value;
}
function register(specifier, parentURL = undefined, options) {
  if (!warned) {
    warned = true;
    process.emitWarning('`module.register()` is deprecated. Use `module.registerHooks()` instead.',
                        'DeprecationWarning', 'DEP0205');
  }
  if (parentURL !== null && typeof parentURL === 'object' && !(parentURL instanceof URL)) {
    options = parentURL;
    parentURL = options.parentURL;
  }
  if (typeof specifier === 'symbol' || typeof parentURL === 'symbol')
    throw new TypeError('Cannot convert a Symbol value to a string');
  const message = { name: 'register', key: `${specifier}`, parentURL: `${parentURL ?? 'data:'}`,
                    data: options?.data };
  if (enqueueRegistration) enqueueRegistration(message);
  else request(message, options?.transferList);
}
function registerCLI(paths, parentURL) {
  const instructions = paths.map(path => {
    const encoded = encodeURIComponent(JSON.stringify(path)).replaceAll("'", '%27')
      .replaceAll('%22', '"').replaceAll('%2F', '/');
    return 'register(' + encoded + ', pathToFileURL("./"))';
  });
  process.emitWarning('`--experimental-loader` may be removed in the future; instead use `register()`:\n' +
    "--import 'data:text/javascript,import { register } from \"node:module\"; " +
    'import { pathToFileURL } from "node:url"; ' + instructions.join('; ') + ";'",
    'ExperimentalWarning');
  for (const key of paths) request({ name: 'register', key, parentURL });
}
function hookFailure(code, message, Type = TypeError) {
  throw R.codedError(new Type(message), code);
}
function validate(name, owner, result) {
  if (typeof result !== 'object' || result === null) {
    const next = name === 'resolve' ? 'nextResolve' : 'nextLoad';
    hookFailure('ERR_INVALID_RETURN_VALUE',
      'Expected an object to be returned from the "' + owner + " hook's " + next +
      '()" function but got ' + R.received(result) + '.');
  }
  function invalid(property, expected) {
    hookFailure('ERR_INVALID_RETURN_PROPERTY_VALUE',
      'Expected ' + expected + ' to be returned for the "' + property + '" from the "' + owner +
      '" hook but got ' + R.received(result[property]) + '.');
  }
  if (name === 'resolve') {
    if (typeof result.url !== 'string') invalid('url', 'a URL string');
    if (!URL.canParse(result.url)) invalid('url', 'a URL string');
    if (result.importAttributes != null && typeof result.importAttributes !== 'object')
      invalid('importAttributes', 'an object');
  } else if (result.source != null && typeof result.source !== 'string' &&
             !R.loaderHooks.sourceBuffer(result.source)) {
    invalid('source', 'a string, an ArrayBuffer, or a TypedArray');
  }
  if (result.format != null && typeof result.format !== 'string') invalid('format', 'a string');
}
function serve(defaults) {
  const { port, conditions } = R.loaderThread;
  const chains = { resolve: [], load: [] };
  let warnedPreload = false;
  let warnedAssertions = false;
  function warnAssertions() {
    if (warnedAssertions) return;
    warnedAssertions = true;
    process.emitWarning('Use `importAttributes` instead of `importAssertions`', 'ExperimentalWarning');
  }
  async function dispatch(name, key, context) {
    Object.defineProperty(context, 'importAssertions', {
      configurable: true,
      get() { warnAssertions(); return this.importAttributes; },
      set(value) { warnAssertions(); this.importAttributes = value; },
    });
    const list = chains[name];
    let finished = false;
    let last;
    async function next(index, key, changes) {
      const target = list[index]?.url ?? 'node:internal/modules/esm/' + name;
      const arg = target + " '" + name + "' hook's " +
        (name === 'resolve' ? 'nextResolve()' : 'nextLoad()');
      if (name === 'resolve') {
        if (typeof key !== 'string') throw R.invalidArgType(arg + ' specifier', 'string', key);
      } else {
        if (typeof key !== 'string') {
          const kind = arg.includes('.') ? 'property' : 'argument';
          hookFailure('ERR_INVALID_ARG_TYPE', 'The "' + arg + ' url" ' + kind +
            ' must be an a URL string. Received ' + R.received(key));
        }
        if (!URL.canParse(key)) {
          const kind = arg.includes('.') ? 'property' : 'argument';
          hookFailure('ERR_INVALID_ARG_VALUE', "The " + kind + " '" + arg +
            " url' should be a URL string. Received " + R.builtins.util.inspect(key));
        }
      }
      if (changes && changes !== context) {
        if (typeof changes !== 'object' || Array.isArray(changes))
          throw R.invalidArgType(arg + ' context', 'object', changes);
        Object.assign(context, changes);
      }
      if (index < 0) {
        finished = true;
        return defaults[name](key, context);
      }
      const { fn, url } = list[index];
      const owner = url + " '" + name + "'";
      last = owner;
      if (typeof fn !== 'function') throw new TypeError('hook is not a function');
      const forward = name === 'resolve' ?
        async function nextResolve(specifier = undefined, context) { return next(index - 1, specifier, context); } :
        async function nextLoad(url = undefined, context) { return next(index - 1, url, context); };
      const output = await fn(key, context, forward);
      if (output?.shortCircuit === true) finished = true;
      if (!output || typeof output !== 'object') validate(name, owner, output);
      return output;
    }
    const result = await next(list.length - 1, key);
    if (!finished) hookFailure('ERR_LOADER_CHAIN_INCOMPLETE',
      '"' + last + '" did not call the next hook in its chain and did not explicitly signal a short circuit. ' +
      "If this is intentional, include `shortCircuit: true` in the hook's return.", Error);
    validate(name, last, result);
    if (name === 'resolve') {
      const { url, format } = result;
      const legacy = !('importAttributes' in result) && 'importAssertions' in result;
      if (legacy) warnAssertions();
      return { url, format, importAttributes: legacy ? result.importAssertions : result.importAttributes };
    }
    const { format, source, responseURL } = result;
    return { format, source, responseURL: responseURL ?? key };
  }
  async function handle(message) {
    const { name, key, parentURL, data, format } = message;
    const importAttributes = message.importAttributes || {};
    if (name === 'register') {
      const resolved = await dispatch('resolve', key, { conditions, importAttributes, parentURL });
      const exports = await defaults.importHook(resolved.url);
      const { initialize, globalPreload, resolve, load } = exports;
      if (resolve) chains.resolve.push({ fn: resolve, url: key });
      if (load) chains.load.push({ fn: load, url: key });
      if (initialize) {
        if (typeof initialize !== 'function') throw new TypeError('initialize is not a function');
        await initialize(data);
      } else if (globalPreload && !warnedPreload) {
        warnedPreload = true;
        process.emitWarning('`globalPreload` has been removed; use `initialize` instead.', 'UnsupportedWarning');
      }
      return;
    }
    return dispatch(name, key, name === 'resolve' ?
      { conditions, importAttributes, parentURL } : { format, importAttributes });
  }
  // --require also runs in the hooks thread. A preload registering a hook
  // there uses this local chain, without starting another hooks worker.
  let registration = Promise.resolve();
  enqueueRegistration = message => {
    registration = registration.then(() => handle(message));
    registration.catch(() => {});
  };
  R.asyncLoader.local = handle;
  H.enableAsyncImport();
  defaults.preload(R.loaderThread.preloads);
  // The caller blocks on one private request. A promise alone does not
  // keep the loader event loop alive. A later request can still use it.
  let outstanding;
  function failure(error) {
    // Plain message cloning drops custom error fields. Serialize the error
    // record before sending it, including failures of the transfer itself.
    let data;
    try { data = R.builtins.v8.serialize(R.describeWorkerFailure(error)); }
    catch { data = R.builtins.v8.serialize(['value', R.builtins.util.inspect(error)]); }
    return { failed: true, failure: data };
  }
  function finish(message, result) {
    if (!message || message !== outstanding) return;
    outstanding = undefined;
    port.ref();
    try {
      // Transfer views by their backing store. Cloning a marked buffer
      // preserves the loader's ownership, as does a bare shared buffer.
      const source = result.failed ? undefined : result.value?.source;
      const buffer = ArrayBuffer.isView(source) ? source.buffer :
        source instanceof ArrayBuffer ? source : undefined;
      const transfer = buffer && !R.isMarkedAsUntransferable(buffer) ? [buffer] : undefined;
      port.postMessage(result, transfer);
    } catch (error) {
      port.postMessage(failure(error));
    }
  }
  process.on('beforeExit', () => finish(outstanding, { unsettled: true }));
  process.on('exit', exit => finish(outstanding, { exit }));
  port.on('message', async message => {
    outstanding = message;
    port.unref();
    let reply;
    try {
      await registration;
      reply = { value: await handle(message) };
    } catch (error) {
      reply = failure(error);
    }
    // Hooks can emit warnings on the next tick. Finish those callbacks
    // before the importer receives the reply and can exit the process.
    process.nextTick(finish, message, reply);
  });
}
R.asyncLoader = {
  register, registerCLI, serve,
  get active() { return channel !== undefined; },
  resolve(key, { parentURL, importAttributes }) {
    return request({ name: 'resolve', key, parentURL, importAttributes });
  },
  load(key, { format, importAttributes }) {
    return request({ name: 'load', key, format, importAttributes });
  },
};
