// A domain stack is associated with an asynchronous execution frame. It is
// installed lazily so ordinary EventEmitters retain their original behavior.
const { events:EventEmitter, async_hooks:{ AsyncLocalStorage } } = R.builtins;
const prefix = R.asyncCore.domainPrefix;
const stacks = new AsyncLocalStorage({ defaultValue:null });
const noDomains = [];
const stack = () => stacks.getStore() ?? noDomains;
// An empty stack initially exposes null. Leaving a domain normally
// exposes undefined, while recovery from a domain error resets it to null.
// Empty asynchronous contexts observe the current process-level value.
let inactive = null;
const active = () => stacks.getStore() === null ? inactive : stack().at(-1);
const hidden = value => ({ value, enumerable:false, writable:true, configurable:true });
const associate = (object, owner) => Object.defineProperty(object, 'domain', hidden(owner));
const localPromise = Object.prototype.isPrototypeOf.bind(Promise.prototype);
let enabled = false;

function annotate(error, owner, thrown, emitter, bound) {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return;
  // A sealed error must still reach the handler that owns it.
  if (!Object.isExtensible(error)) return;
  associate(error, owner);
  error.domainThrown = thrown;
  if (emitter) error.domainEmitter = emitter;
  if (bound) error.domainBound = bound;
}
function runIn(owner, fn, receiver, args) {
  owner.enter();
  // A throw leaves the domain entered until a surrounding user catch or
  // uncaught-exception dispatch handles it. Catching here would steal errors
  // from synchronous try/catch blocks in application code.
  const value = Reflect.apply(fn, receiver, args);
  owner.exit();
  return value;
}
class Domain extends EventEmitter {
  constructor() {
    super();
    this.members = [];
  }
  _errorHandler(error) { return onUncaught(error, this); }
  enter() { stacks.enterWith([...stack(), this]); }
  exit() {
    const frames = stack();
    const keep = prefix(frames, this, false);
    if (keep < frames.length) {
      if (!keep) inactive = undefined;
      stacks.enterWith(frames.slice(0, keep));
    }
  }
  add(member) {
    if (member === this || member.domain === this) return;
    if (member instanceof Domain) {
      for (let owner = this.domain; owner instanceof Domain; owner = owner.domain) {
        if (owner === member) return;
      }
    }
    if (member.domain instanceof Domain) member.domain.remove(member);
    associate(member, this);
    this.members.push(member);
  }
  remove(member) {
    member.domain = null;
    const i = this.members.indexOf(member);
    if (i !== -1) this.members.splice(i, 1);
  }
  run(fn, ...args) { return runIn(this, fn, this, args); }
  intercept(fn) {
    const owner = this;
    return function runIntercepted(...args) {
      const error = args.shift();
      if (error && R.builtins.util.types.isNativeError(error)) {
        annotate(error, owner, false, undefined, fn);
        owner.emit('error', error);
        return;
      }
      return runIn(owner, fn, this, args);
    };
  }
  bind(fn) {
    const owner = this;
    function runBound(...args) { return runIn(owner, fn, this, args); }
    associate(runBound, owner);
    return runBound;
  }
}
Object.defineProperty(Domain.prototype, 'members', hidden(undefined));
function create() { return new Domain(); }
function onUncaught(error, owner = active()) {
  if (!(owner instanceof Domain)) return false;
  const frames = stack();
  const keep = prefix(frames, owner, true);
  const parents = frames.slice(0, keep);
  stacks.enterWith(parents);
  annotate(error, owner, true);
  const parent = parents.at(-1);
  if (!owner.listenerCount('error')) {
    if (parent && parent !== owner) return onUncaught(error, parent);
    return false;
  }
  try {
    owner.emit('error', error);
    if (!parents.length) inactive = null;
    return true;
  } catch (handlerError) {
    if (parent && parent !== owner && onUncaught(handlerError, parent)) return true;
    throw handlerError;
  }
}
function emitInDomain(emitter, type, args, dispatch) {
  const owner = emitter.domain;
  if (!(owner instanceof Domain)) return dispatch();
  if (type === 'error' && !emitter.listenerCount('error')) {
    const error = args[0] || Object.assign(new Error('Unhandled error.'), { code:'ERR_UNHANDLED_ERROR' });
    annotate(error, owner, false, emitter);
    const frames = stack();
    // An explicit 'error' event temporarily leaves the active domain. Restore
    // its full stack before returning to the caller of emit().
    const keep = prefix(frames, frames.at(-1), true);
    // Even after a previous run() left an empty stack as undefined, a
    // parentless synchronous error handler sees null. Its queued children
    // should see the restored inactive state when they later run.
    const previous = inactive;
    if (!keep) inactive = null;
    try { stacks.run(keep ? frames.slice(0, keep) : null, () => owner.emit('error', error)); }
    finally { inactive = previous; }
    return false;
  }
  return runIn(owner, dispatch, emitter, []);
}
const exported = {
  get _stack() { return stack(); },
  Domain, createDomain:create, create,
  get active() { return active(); },
  set active(value) {
    if (value == null) inactive = value;
    stacks.enterWith(value ? [value] : value === null ? null : []);
  },
};
function enable() {
  if (enabled) return exported;
  enabled = true;
  EventEmitter.usingDomains = true;
  Object.defineProperty(process, 'domain', {
    enumerable:true, configurable:true, get:active,
    set(value) { exported.active = value; },
  });
  R.linkEmitterDomain = emitter => associate(emitter, emitter instanceof Domain ? null : active() ?? null);
  R.emitInDomain = emitInDomain;
  // The visible property follows the domain that constructed the promise.
  // An unhandled rejection belongs to the domain that actually rejected it,
  // which can be different or absent. Avoid adding properties across realms.
  const settledIn = new WeakMap();
  R.observeDomainPromises(promise => {
    const owner = active();
    if (owner && localPromise(promise)) associate(promise, owner);
  }, promise => {
    const owner = active();
    if (owner) settledIn.set(promise, owner);
  });
  const rejection = R.rejection;
  R.rejection = (reason, promise, id) => {
    const owner = settledIn.get(promise);
    if (!owner) return rejection(reason, promise, id);
    // A domain without a listener must throw through the normal uncaught
    // exception path. The domain event receives the original rejection.
    return stacks.run([], () => owner.emit('error', reason));
  };
  R.enterCallbackDomain = () => {
    // The async continuation inherits only the active domain, except when
    // none was active. Its stack is independent of the creating call.
    const owner = active();
    if (owner) {
      inactive = undefined;
      if (stack().length > 1) stacks.enterWith([owner]);
    } else if (stacks.getStore() !== null && inactive === null) {
      stacks.enterWith(null);
    }
  };
  R.handleDomainError = error => onUncaught(error);
  R.replDomainError = error => {
    const owner = active();
    if (!owner?.listenerCount('error')) return false;
    return owner.emit('error', error);
  };
  const uncaught = R.uncaught;
  R.uncaught = (error, origin) => {
    if (!active()) return uncaught(error, origin);
    let handled;
    try { handled = onUncaught(error); }
    finally { stacks.enterWith(null); }
    if (handled) R.resumeTicks();
    return handled || uncaught(error, origin);
  };
  // A process callback with a domain still entered at shutdown uses the
  // deprecated implicit make-callback domain binding. Warn once per process.
  const beforeExit = R.beforeExit;
  let warned = false;
  R.beforeExit = () => {
    if (!warned && active()) {
      warned = true;
      process.emitWarning('Using a domain property in MakeCallback is deprecated. ' +
        'Use the async_context variant of MakeCallback or the AsyncResource class instead. ' +
        '(Triggered by calling emit on process.)', 'DeprecationWarning', 'DEP0097');
    }
    return beforeExit();
  };
  return exported;
}
if (!('domain' in process)) process.domain = null;
Object.defineProperty(R.builtins, 'domain', { enumerable:true, get:enable });
