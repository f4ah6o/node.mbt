///|
/// Recursive watches own several libuv handles. Apply the same ref policy to
/// newly discovered directories as to the original root and close stale
/// children when a subtree disappears.
priv struct WatchSet {
  handles : Map[String, Int32]
  control : (Int32, Int32) -> Unit
  mut closed : Bool
  mut referenced : Bool
}

///|
fn WatchSet::new(
  referenced : Bool,
  control : (Int32, Int32) -> Unit,
) -> WatchSet {
  { handles: {}, control, closed: false, referenced, }
}

///|
fn WatchSet::attach(self : WatchSet, path : String, id : Int32) -> Unit {
  if self.closed || self.handles.contains(path) {
    (self.control)(id, -1)
  } else {
    self.handles[path] = id
    if !self.referenced {
      (self.control)(id, 0)
    }
  }
}

///|
fn WatchSet::detach(self : WatchSet, path : String) -> Unit {
  let removed : Array[String] = []
  let prefix = path + "/"
  for key, id in self.handles {
    if key == path || key.has_prefix(prefix) {
      (self.control)(id, -1)
      removed.push(key)
    }
  }
  for key in removed {
    self.handles.remove(key)
  }
}

///|
fn WatchSet::set_ref(self : WatchSet, referenced : Bool) -> Unit {
  if self.referenced != referenced {
    self.referenced = referenced
    for _, id in self.handles {
      (self.control)(id, if referenced { 1 } else { 0 })
    }
  }
}

///|
fn WatchSet::close(self : WatchSet) -> Bool {
  if self.closed {
    return false
  }
  self.closed = true
  for _, id in self.handles {
    (self.control)(id, -1)
  }
  self.handles.clear()
  true
}

///|
#external
priv type Change

///|
priv struct Backlog {
  events : @queue.Queue[Change]
  limit : Int32
  fail_on_overflow : Bool
}

///|
fn Backlog::new(limit : Int32, fail_on_overflow : Bool) -> Backlog {
  { events: @queue.Queue([]), limit, fail_on_overflow, }
}

///|
fn Backlog::enqueue(self : Backlog, event : Change) -> String {
  if self.events.length() >= self.limit {
    return if self.fail_on_overflow { "error" } else { "drop" }
  }
  self.events.push(event)
  "queued"
}

///|
fn Backlog::take(self : Backlog, empty : Change) -> Change {
  self.events.pop().unwrap_or(empty)
}

///|
extern "js" fn bind_watch(
  create : (Bool, (Int32, Int32) -> Unit) -> WatchSet,
  attach : (WatchSet, String, Int32) -> Unit,
  detach : (WatchSet, String) -> Unit,
  owns : (WatchSet, String, Int32) -> Bool,
  set_ref : (WatchSet, Bool) -> Unit,
  close : (WatchSet) -> Bool,
  backlog : (Int32, Bool) -> Backlog,
  enqueue : (Backlog, Change) -> String,
  take : (Backlog, Change) -> Change,
) -> Unit =
  #| (create, attach, detach, owns, ref, close, backlog, enqueue, take) => {
  #|   globalThis.__nodeMbt.fsWatchCore = { create, attach, detach, owns, ref, close, backlog, enqueue, take };
  #| }

///|
fn install_watch() -> Unit {
  bind_watch(
    WatchSet::new,
    WatchSet::attach,
    WatchSet::detach,
    (w, key, id) => w.handles.get(key) == Some(id),
    WatchSet::set_ref,
    WatchSet::close,
    Backlog::new,
    Backlog::enqueue,
    Backlog::take,
  )
}
