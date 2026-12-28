///|
/// JS retains stores and resources directly. A store may be undefined (which
/// must mask defaultValue), circular, or an object with identity semantics.
#external
priv type Value

///|
priv struct Binding {
  value : Value
}

///|
priv struct Frame {
  stores : Map[Int32, Binding]
  id : Int32
  trigger : Int32
  resource : Value
}

///|
fn root(resource : Value) -> Frame {
  { stores: {}, id: 1, trigger: 0, resource, }
}

///|
/// A new async resource captures the current frame. Only run/enterWith make
/// a new binding map: changing a sibling task's store would leak context.
fn Frame::fork(
  self : Frame,
  resource : Value,
  id : Int32,
  trigger : Int32,
) -> Frame {
  { stores: self.stores, id, trigger, resource, }
}

///|
fn Frame::bind(self : Frame, key : Int32, value : Value) -> Frame {
  let stores = self.stores.copy()
  stores[key] = { value, }
  { ..self, stores, }
}

///|
/// Restore only the binding owned by a run/withScope call. Unrelated stores
/// can be entered or disabled during that callback, even across await.
fn Frame::restore(self : Frame, previous : Frame, key : Int32) -> Frame {
  let stores = self.stores.copy()
  match previous.stores.get(key) {
    Some(binding) => stores[key] = binding
    None => stores.remove(key)
  }
  { ..self, stores, }
}

///|
fn Frame::read(self : Frame, key : Int32, fallback : Value) -> Value {
  match self.stores.get(key) {
    Some(binding) => binding.value
    None => fallback
  }
}

///|
fn Frame::discard(self : Frame, key : Int32) -> Unit {
  self.stores.remove(key)
}

///|
/// The JS-facing frame view is cached by store identity. Forking a resource
/// keeps that identity, while binding replaces it with a distinct map.
fn Frame::visit(self : Frame, each : (Int32, Value) -> Unit) -> Unit {
  for key, entry in self.stores {
    each(key, entry.value)
  }
}

///|
extern "js" fn register(
  root : (Value) -> Frame,
  fork : (Frame, Value, Int32, Int32) -> Frame,
  bind : (Frame, Int32, Value) -> Frame,
  restore : (Frame, Frame, Int32) -> Frame,
  read : (Frame, Int32, Value) -> Value,
  discard : (Frame, Int32) -> Unit,
  id : (Frame) -> Int32,
  trigger : (Frame) -> Int32,
  resource : (Frame) -> Value,
  next_id : () -> Int32,
  slot : () -> Int32,
  stores : (Frame) -> Map[Int32, Binding],
  visit : (Frame, (Int32, Value) -> Unit) -> Unit,
) -> Unit =
  #| (root, fork, bind, restore, read, discard, id, trigger, resource, nextId, slot, stores, visit) => {
  #|   globalThis.__nodeMbt.asyncCore = {
  #|     root, fork, bind, restore, read, discard, id, trigger, resource, nextId, slot, stores, visit,
  #|   };
  #| }

///|
pub fn install() -> Unit {
  let sequence = Ref(1)
  let key = Ref(0)
  register(
    root,
    Frame::fork,
    Frame::bind,
    Frame::restore,
    Frame::read,
    Frame::discard,
    frame => frame.id,
    frame => frame.trigger,
    frame => frame.resource,
    () => {
      sequence.val += 1
      sequence.val
    },
    () => {
      key.val += 1
      key.val
    },
    frame => frame.stores,
    Frame::visit,
  )
  install_domains(domain_prefix)
}
