// A named channel stays strongly reachable while a subscriber or store is
// registered. Otherwise it may be collected, along with its registry entry.
const core = R.diagnostics;
const registry = new Map();
const records = new WeakMap();
const cleanup = new FinalizationRegistry(({ name, ref }) => {
  if (registry.get(name) === ref) registry.delete(name);
});
function lookup(name) { return registry.get(name)?.deref(); }
function refresh(object) {
  const { ref, data } = records.get(object);
  ref.active = core.active(data) ? object : null;
}
function invalid(name, expected, property = false) {
  const message = 'The "' + name + '" ' + (property ? 'property' : 'argument') + ' must be ' + expected;
  const error = Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_TYPE' });
  Object.defineProperty(error, 'toString', {
    configurable: true, writable: true,
    value() { return this.name + ' [' + this.code + ']: ' + this.message; },
  });
  throw error;
}
function report(error) {
  process.nextTick(() => { throw error; });
}
function scope(done) {
  return {
    [Symbol.dispose]() {
      const release = done;
      done = undefined;
      release?.();
    },
  };
}
class Channel {
  constructor(name) {
    if (typeof name !== 'string' && typeof name !== 'symbol')
      invalid('channel', 'one of type string or symbol');
    this.name = name;
    this._index = undefined;
    const ref = new WeakRef(this);
    records.set(this, { ref, data: core.make() });
    registry.set(name, ref);
    cleanup.register(this, { name, ref });
  }
  get hasSubscribers() { return core.active(records.get(this).data); }
  subscribe(callback) {
    if (typeof callback !== 'function') invalid('subscription', 'of type function');
    core.subscribe(records.get(this).data, callback);
    refresh(this);
  }
  unsubscribe(callback) {
    const removed = core.unsubscribe(records.get(this).data, callback);
    if (removed) refresh(this);
    return removed;
  }
  publish(message) {
    if (!this.hasSubscribers) return;
    core.publish(records.get(this).data, callback => {
      try { callback(message, this.name); }
      catch (error) { report(error); }
    });
  }
  bindStore(store, transform) {
    core.bind(records.get(this).data, store, transform);
    refresh(this);
  }
  unbindStore(store) {
    const removed = core.unbind(records.get(this).data, store);
    if (removed) refresh(this);
    return removed;
  }
  runStores(context, fn, receiver, ...args) {
    if (!this.hasSubscribers) return Reflect.apply(fn, receiver, args);
    let invoke = () => {
      this.publish(context);
      return Reflect.apply(fn, receiver, args);
    };
    core.bindings(records.get(this).data, (store, transform) => {
      const next = invoke;
      invoke = () => {
        let value;
        try { value = transform ? transform(context) : context; }
        catch (error) { report(error); return next(); }
        return store.run(value, next);
      };
    });
    return invoke();
  }
  withStoreScope(context = undefined) {
    const scopes = [];
    core.bindings(records.get(this).data, (store, transform) => {
      try { scopes.push(store.withScope(transform ? transform(context) : context)); }
      catch (error) { report(error); }
    });
    this.publish(context);
    return scope(() => {
      while (scopes.length) scopes.pop()[Symbol.dispose]();
    });
  }
}
function channel(name) { return lookup(name) || new Channel(name); }
function hasSubscribers(name) { return lookup(name)?.hasSubscribers ?? false; }
function subscribe(name, fn) { channel(name).subscribe(fn); }
function unsubscribe(name, fn) { return lookup(name)?.unsubscribe(fn) ?? false; }

const groups = new WeakMap();
function initialize(group, source, trace) {
  const named = typeof source === 'string';
  if (!named && (source == null || typeof source !== 'object'))
    invalid('nameOrChannels', 'of type string or an instance of ' +
      (trace ? 'TracingChannel' : 'BoundedChannel') + ' or Object');
  const topics = [];
  core.topics(named ? source : '', trace, (key, name) => {
    const item = named ? channel(name) : source[key];
    if (item == null) throw new TypeError('Cannot convert undefined or null to object');
    if (!(item instanceof Channel)) invalid('nameOrChannels.' + key, 'an instance of Channel', true);
    Object.defineProperty(group, key, { value: item, configurable: true });
    topics.push(key);
  });
  groups.set(group, topics);
}
function active(group) { return groups.get(group).some(key => group[key].hasSubscribers); }
function subscriptions(group, handlers, remove) {
  let found = true;
  for (const key of groups.get(group)) {
    const handler = handlers[key];
    if (!handler) continue;
    if (remove) {
      if (!group[key].unsubscribe(handler)) found = false;
    } else group[key].subscribe(handler);
  }
  return found;
}
class BoundedChannel {
  constructor(nameOrChannels) { initialize(this, nameOrChannels, false); }
  get hasSubscribers() { return active(this); }
  subscribe(handlers) { subscriptions(this, handlers, false); }
  unsubscribe(handlers) { return subscriptions(this, handlers, true); }
  withScope(context = Object.create(null)) {
    const current = this.start.withStoreScope(context);
    return scope(() => {
      try { this.end.publish(context); }
      finally { current[Symbol.dispose](); }
    });
  }
  run(context, fn, receiver, ...args) {
    if (!this.hasSubscribers) return Reflect.apply(fn, receiver, args);
    return this.start.runStores(context, () => {
      try { return Reflect.apply(fn, receiver, args); }
      finally { this.end.publish(context); }
    });
  }
}
function trace(group, context, fn) {
  return group.start.runStores(context, () => {
    try { return fn(); }
    catch (error) {
      context.error = error;
      group.error.publish(context);
      throw error;
    } finally { group.end.publish(context); }
  });
}
function complete(group, context, failed, value, fn) {
  if (failed) {
    context.error = value;
    group.error.publish(context);
  } else context.result = value;
  return group.asyncStart.runStores(context, () => {
    try { return fn(); }
    finally { group.asyncEnd.publish(context); }
  });
}
class TracingChannel {
  constructor(nameOrChannels) { initialize(this, nameOrChannels, true); }
  get hasSubscribers() { return active(this); }
  subscribe(handlers) { subscriptions(this, handlers, false); }
  unsubscribe(handlers) { return subscriptions(this, handlers, true); }
  traceSync(fn, context = Object.create(null), receiver, ...args) {
    if (!this.hasSubscribers) return Reflect.apply(fn, receiver, args);
    return trace(this, context, () => {
      const result = Reflect.apply(fn, receiver, args);
      context.result = result;
      return result;
    });
  }
  tracePromise(fn, context = Object.create(null), receiver, ...args) {
    if (!this.hasSubscribers) return Reflect.apply(fn, receiver, args);
    return trace(this, context, () => {
      const pending = Reflect.apply(fn, receiver, args);
      if (typeof pending?.then !== 'function') {
        context.result = pending;
        process.emitWarning("tracePromise was called with the function '" +
          (fn.name || '<anonymous>') + "', which returned a non-thenable.");
        return pending;
      }
      // Preserve user thenables and Promise subclasses. Return a chained
      // native Promise for ordinary calls so rejection stays observable.
      const chain = Object.getPrototypeOf(pending) === Promise.prototype;
      const observed = pending.then(
        value => complete(this, context, false, value, () => value),
        error => complete(this, context, true, error, () => { if (chain) throw error; }),
      );
      return chain ? observed : pending;
    });
  }
  traceCallback(fn, position = -1, context = Object.create(null), receiver, ...args) {
    if (!this.hasSubscribers) return Reflect.apply(fn, receiver, args);
    const i = position < 0 ? args.length + position : position;
    const callback = args[i];
    if (typeof callback !== 'function') invalid('callback', 'of type function');
    const group = this;
    args[i] = function (...reply) {
      return complete(group, context, !!reply[0], reply[0] || reply[1],
        () => Reflect.apply(callback, this, reply));
    };
    return trace(this, context, () => Reflect.apply(fn, receiver, args));
  }
}
function boundedChannel(nameOrChannels) { return new BoundedChannel(nameOrChannels); }
function tracingChannel(nameOrChannels) { return new TracingChannel(nameOrChannels); }

R.builtins.diagnostics_channel = {
  channel, hasSubscribers, subscribe, tracingChannel, unsubscribe, boundedChannel,
  Channel, BoundedChannel,
};
