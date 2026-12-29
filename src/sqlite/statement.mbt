///|
/// Binding indexes in SQLite start at 1. Explicit ?NNN can leave unused
/// slots before NNN. Named slots are skipped for positional arguments.
priv struct Plan {
  named : Map[String, Int32]
  bare : Map[String, String]
  slots : Array[Int32]
  mut count : Int32
  mut conflict : String
}

///|
fn Plan::new() -> Plan {
  { named: {}, bare: {}, slots: [], count: 0, conflict: "", }
}

///|
fn Plan::add(self : Plan, name : String) -> Unit {
  self.count += 1
  if name.is_empty() || name.has_prefix("?") {
    self.slots.push(self.count)
  }
  if !name.is_empty() {
    self.named[name] = self.count
    let key = name[1:].to_owned()
    match self.bare.get(key) {
      Some(other) if other != name && self.conflict.is_empty() =>
        self.conflict = "Cannot create bare named parameter '\{key}' because of conflicting names '\{other}' and '\{name}'."
      _ => self.bare[key] = name
    }
  }
}

///|
fn Plan::resolve(self : Plan, name : String, bare : Bool) -> Int32 {
  if self.named.get(name) is Some(index) {
    return index
  }
  if bare && self.bare.get(name) is Some(prefixed) {
    return self.named.get(prefixed).unwrap_or(0)
  }
  0
}

///|
fn Plan::slot(self : Plan, position : Int32) -> Int32 {
  if position < self.slots.length() {
    self.slots[position]
  } else {
    // Let the library return the extended result code for an excess argument.
    self.count + 1
  }
}

///|
/// A get/all/run or another iterator resets the same VM. A displaced
/// iterator must not reset or advance the new invocation.
priv struct Cursor {
  mut generation : Int32
  mut executing : Bool
  mut closed : Bool
}

///|
fn Cursor::new() -> Cursor {
  { generation: 0, executing: false, closed: false, }
}

///|
/// A new execution passes zero. Iterators check a positive generation.
/// A close attempt passes -1 to acquire the lock without invalidating
/// the iterator until the host has accepted the close.
fn Cursor::enter(self : Cursor, expected : Int32) -> Int32 {
  if self.closed {
    return -1
  }
  if self.executing {
    return -2
  }
  if expected > 0 && expected != self.generation {
    return -3
  }
  if expected == 0 {
    self.generation = if self.generation == 0x7fffffff {
      1
    } else {
      self.generation + 1
    }
  }
  self.executing = true
  self.generation
}

///|
fn Cursor::leave(self : Cursor) -> Unit {
  self.executing = false
}

///|
/// A tag store retains a bounded number of statement handles. Reusing a
/// template moves it to the end of the list. The adapter keeps JS handles.
priv struct Cache {
  capacity : Int32
  next : Map[String, String]
  prev : Map[String, String]
  mut first : String
  mut last : String
}

///|
fn Cache::new(capacity : Int32) -> Cache {
  { capacity, next: {}, prev: {}, first: "", last: "", }
}

///|
fn Cache::remove(self : Cache, key : String) -> Unit {
  let left = self.prev.get(key).unwrap_or("")
  let right = self.next.get(key).unwrap_or("")
  if left.is_empty() {
    self.first = right
  } else {
    self.next[left] = right
  }
  if right.is_empty() {
    self.last = left
  } else {
    self.prev[right] = left
  }
  self.prev.remove(key)
  self.next.remove(key)
}

///|
fn Cache::touch(self : Cache, key : String) -> String {
  if self.next.contains(key) {
    self.remove(key)
  }
  self.prev[key] = self.last
  self.next[key] = ""
  if self.last.is_empty() {
    self.first = key
  } else {
    self.next[self.last] = key
  }
  self.last = key
  if self.next.length() <= self.capacity {
    return ""
  }
  let retired = self.first
  self.remove(retired)
  retired
}

///|
extern "js" fn expose(
  plan : () -> Plan,
  add : (Plan, String) -> Unit,
  conflict : (Plan) -> String,
  resolve : (Plan, String, Bool) -> Int32,
  slot : (Plan, Int32) -> Int32,
  cursor : () -> Cursor,
  enter : (Cursor, Int32) -> Int32,
  leave : (Cursor) -> Unit,
  close : (Cursor) -> Unit,
  cache : (Int32) -> Cache,
  touch : (Cache, String) -> String,
  remove : (Cache, String) -> Unit,
) -> Unit =
  #| (plan, add, conflict, resolve, slot, cursor, enter, leave, close, cache, touch, remove) => {
  #|   globalThis.__nodeMbt.sqliteCore = {plan, add, conflict, resolve, slot, cursor, enter,
  #|                                      leave, close, cache, touch, remove};
  #| }

///|
pub fn install() -> Unit {
  expose(
    Plan::new,
    Plan::add,
    p => p.conflict,
    Plan::resolve,
    Plan::slot,
    Cursor::new,
    Cursor::enter,
    Cursor::leave,
    c => c.closed = true,
    Cache::new,
    Cache::touch,
    Cache::remove,
  )
}
