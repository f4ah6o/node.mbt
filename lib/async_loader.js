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
  if (reply.symbol !== undefined) throw Symbol.for(reply.symbol);
  if (reply.exit !== undefined) return process.exit(reply.exit);
  if (reply.failed) {
    const value = reply.value;
    if (reply.code !== undefined && value && typeof value === 'object') value.code = reply.code;
    throw value;
  }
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
             !(result.source instanceof ArrayBuffer) && !ArrayBuffer.isView(result.source)) {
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
      if (changes && changes !== context) Object.assign(context, changes);
      if (index < 0) {
        finished = true;
        return defaults[name](key, context);
      }
      const { fn, url } = list[index];
      const owner = url + " '" + name + "'";
      last = owner;
      if (typeof fn !== 'function') throw new TypeError('hook is not a function');
      const output = await fn(key, context, (id, more) => next(index - 1, id, more));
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
  defaults.preload(R.loaderThread.preloads);
  // The caller blocks on one private request. A promise alone does not
  // keep the loader event loop alive. A later request can still use it.
  let outstanding;
  function finish(message, result) {
    if (!message || message !== outstanding) return;
    outstanding = undefined;
    port.ref();
    try {
      port.postMessage(result);
    } catch (error) {
      if (!result.failed) return port.postMessage({ failed: true, value: error });
      if (typeof result.value === 'symbol') {
        port.postMessage({ symbol: result.value.description ?? '' });
      } else {
        port.postMessage({ failed: true, value: R.builtins.util.inspect(result.value) });
      }
    }
  }
  process.on('beforeExit', () => finish(outstanding, { unsettled: true }));
  process.on('exit', exit => finish(outstanding, { exit }));
  port.on('message', async message => {
    outstanding = message;
    port.unref();
    try {
      await registration;
      finish(message, { value: await handle(message) });
    } catch (error) {
      finish(message, { failed: true, value: error, code: error?.code });
    }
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
