///|
/// Own watcher registrations and close stale children when a subtree
/// disappears. Native registrations inherit the set's ref policy.
priv struct WatchSet {
  handles : Map[String, Int32]
  entries : Map[String, Int32]
  control : (Int32, Int32) -> Unit
  mut closed : Bool
  mut referenced : Bool
}

///|
fn WatchSet::new(
  referenced : Bool,
  control : (Int32, Int32) -> Unit,
) -> WatchSet {
  { handles: {}, entries: {}, control, closed: false, referenced, }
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
    if path.is_empty() || key == path || key.has_prefix(prefix) {
      (self.control)(id, -1)
      removed.push(key)
    }
  }
  for key in removed {
    self.handles.remove(key)
  }
  removed.clear()
  for key, _ in self.entries {
    if path.is_empty() || key == path || key.has_prefix(prefix) {
      removed.push(key)
    }
  }
  for key in removed {
    self.entries.remove(key)
  }
}

///|
/// On Linux a directory's event mask does not distinguish the replacement
/// of a known file from creation of a new one. Compare the observed entry
/// with the last scan, including changes between file, directory and link.
/// The type codes are the same as file_type, with 0 for a vanished entry.
fn WatchSet::observe(
  self : WatchSet,
  path : String,
  kind : Int32,
  initial : Bool,
) -> String {
  if self.closed {
    return "skip"
  }
  let previous = self.entries.get(path).unwrap_or(0)
  if previous == kind {
    return match kind {
      0 => "skip"
      2 => "scan"
      3 => "rename"
      _ => "change"
    }
  }
  if previous != 0 {
    if previous == 2 || previous == 3 || self.handles.contains(path) {
      self.detach(path)
    } else {
      self.entries.remove(path)
    }
  }
  if kind != 0 {
    self.entries[path] = kind
  }
  if initial {
    "init"
  } else {
    "rename"
  }
}

///|
fn WatchSet::set_ref(self : WatchSet, referenced : Bool) -> Unit {
  if self.referenced != referenced {
    self.referenced = referenced
    self.ref_children(referenced)
  }
}

///|
/// A recursive watcher delegates every ref/unref to its current children.
/// Future children still start with the original persistent option.
fn WatchSet::ref_children(self : WatchSet, referenced : Bool) -> Unit {
  for _, id in self.handles {
    (self.control)(id, if referenced { 1 } else { 0 })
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
  self.entries.clear()
  true
}

///|
/// watchFile shares one poll handle among all listeners of a resolved path.
/// Keep the maximum and current count separate: adding another listener
/// does not by itself change the underlying handle's ref state.
priv struct PollRefs {
  handles : WatchSet
  mut total : Int32
  mut held : Int32
}

///|
fn PollRefs::new(handles : WatchSet) -> PollRefs {
  { handles, total: 1, held: if handles.referenced { 1 } else { 0 }, }
}

///|
fn PollRefs::hold(self : PollRefs, enable : Bool) -> Unit {
  if self.handles.closed {
    return
  }
  if enable && self.held < self.total {
    if self.held == 0 {
      self.handles.set_ref(true)
    }
    self.held += 1
  } else if !enable && self.held > 0 {
    self.held -= 1
    if self.held == 0 {
      self.handles.set_ref(false)
    }
  }
}

///|
fn PollRefs::subscribe(self : PollRefs, add : Bool) -> Unit {
  if self.handles.closed {
    return
  }
  if add {
    self.total += 1
    self.held += 1
  } else if self.total > 0 {
    self.total -= 1
    self.hold(false)
  }
}

///|
fn PollRefs::clear(self : PollRefs) -> Unit {
  self.total = 0
  self.held = 0
  self.handles.set_ref(false)
}

///|
#external
priv type Change

///|
priv struct Backlog[A] {
  events : @queue.Queue[A]
  limit : Int32
  fail_on_overflow : Bool
}

///|
fn[A] Backlog::new(limit : Int32, fail_on_overflow : Bool) -> Backlog[A] {
  { events: @queue.Queue([]), limit, fail_on_overflow, }
}

///|
fn[A] Backlog::enqueue(self : Backlog[A], event : A) -> String {
  if self.events.length() >= self.limit {
    if self.fail_on_overflow {
      // The consumer sees the overflow in place of all pending events.
      self.events.clear()
      return "error"
    }
    return "drop"
  }
  self.events.push(event)
  "queued"
}

///|
fn[A] Backlog::take(self : Backlog[A], empty : A) -> A {
  self.events.pop().unwrap_or(empty)
}

///|
extern "js" fn bind_watch(
  create : (Bool, (Int32, Int32) -> Unit) -> WatchSet,
  attach : (WatchSet, String, Int32) -> Unit,
  detach : (WatchSet, String) -> Unit,
  owns : (WatchSet, String, Int32) -> Bool,
  observe : (WatchSet, String, Int32, Bool) -> String,
  known : (WatchSet, String) -> Bool,
  armed : (WatchSet, String) -> Bool,
  set_ref : (WatchSet, Bool) -> Unit,
  ref_children : (WatchSet, Bool) -> Unit,
  close : (WatchSet) -> Bool,
  poll : (WatchSet) -> PollRefs,
  hold : (PollRefs, Bool) -> Unit,
  subscribe : (PollRefs, Bool) -> Unit,
  clear : (PollRefs) -> Unit,
  backlog : (Int32, Bool) -> Backlog[Change],
  enqueue : (Backlog[Change], Change) -> String,
  take : (Backlog[Change], Change) -> Change,
) -> Unit =
  #| (create, attach, detach, owns, observe, known, armed, ref, refChildren, close, poll, hold, subscribe, clear, backlog, enqueue, take) => {
  #|   globalThis.__nodeMbt.fsWatchCore = { create, attach, detach, owns, observe, known, armed, ref, refChildren, close, poll, hold, subscribe, clear, backlog, enqueue, take };
  #| }

///|
fn install_watch() -> Unit {
  bind_watch(
    WatchSet::new,
    WatchSet::attach,
    WatchSet::detach,
    (w, key, id) => w.handles.get(key) == Some(id),
    WatchSet::observe,
    (w, key) => w.entries.contains(key),
    (w, key) => w.handles.contains(key),
    WatchSet::set_ref,
    WatchSet::ref_children,
    WatchSet::close,
    PollRefs::new,
    PollRefs::hold,
    PollRefs::subscribe,
    PollRefs::clear,
    Backlog::new,
    Backlog::enqueue,
    Backlog::take,
  )
}
