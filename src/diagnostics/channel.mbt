///|
/// Subscriber functions and AsyncLocalStorage instances keep their JS
/// identities. In particular, two distinct symbols may have the same name.
#external
priv type Value

///|
extern "js" fn same(left : Value, right : Value) -> Bool =
  #| (left, right) => left === right

///|
priv struct Channel {
  handlers : Array[Value]
  stores : Array[(Value, Value)]
}

///|
fn Channel::new() -> Channel {
  { handlers: [], stores: [], }
}

///|
fn Channel::active(self : Channel) -> Bool {
  !self.handlers.is_empty() || !self.stores.is_empty()
}

///|
fn Channel::unsubscribe(self : Channel, callback : Value) -> Bool {
  guard self.handlers.search_by(handler => same(handler, callback))
    is Some(index) else {
    return false
  }
  ignore(self.handlers.remove(index))
  true
}

///|
/// A subscriber may remove itself or another subscriber during publication.
/// Such changes affect the next publication, including a nested publish.
fn Channel::publish(self : Channel, send : (Value) -> Unit) -> Unit {
  for handler in self.handlers.copy() {
    send(handler)
  }
}

///|
fn Channel::bind(self : Channel, store : Value, transform : Value) -> Unit {
  let binding = (store, transform)
  if self.stores.search_by(pair => same(pair.0, store)) is Some(index) {
    self.stores[index] = binding
  } else {
    self.stores.push(binding)
  }
}

///|
fn Channel::unbind(self : Channel, store : Value) -> Bool {
  guard self.stores.search_by(pair => same(pair.0, store)) is Some(index) else {
    return false
  }
  ignore(self.stores.remove(index))
  true
}

///|
fn Channel::bindings(self : Channel, visit : (Value, Value) -> Unit) -> Unit {
  for (store, transform) in self.stores.copy() {
    visit(store, transform)
  }
}

///|
fn topics(
  prefix : String,
  trace : Bool,
  add : (String, String) -> Unit,
) -> Unit {
  let phases = if trace {
    ["start", "end", "asyncStart", "asyncEnd", "error"]
  } else {
    ["start", "end"]
  }
  for phase in phases {
    add(phase, "tracing:\{prefix}:\{phase}")
  }
}

///|
extern "js" fn install_api(
  make : () -> Channel,
  active : (Channel) -> Bool,
  subscribe : (Channel, Value) -> Unit,
  unsubscribe : (Channel, Value) -> Bool,
  publish : (Channel, (Value) -> Unit) -> Unit,
  bind : (Channel, Value, Value) -> Unit,
  unbind : (Channel, Value) -> Bool,
  bindings : (Channel, (Value, Value) -> Unit) -> Unit,
  topics : (String, Bool, (String, String) -> Unit) -> Unit,
) -> Unit =
  #| (make, active, subscribe, unsubscribe, publish, bind, unbind, bindings, topics) => {
  #|   globalThis.__nodeMbt.diagnostics = {
  #|     make, active, subscribe, unsubscribe, publish, bind, unbind, bindings, topics
  #|   };
  #| }

///|
pub fn install() -> Unit {
  install_traces()
  install_api(
    Channel::new,
    Channel::active,
    (state, callback) => state.handlers.push(callback),
    Channel::unsubscribe,
    Channel::publish,
    Channel::bind,
    Channel::unbind,
    Channel::bindings,
    topics,
  )
}
