///|
#external
priv type TimingHandle

///|
/// Performance entries stay alive while they are visible to callers.
/// The overflow queue is separate so a buffer-full handler can clear
/// the main timeline and create room before pending resources are copied.
priv struct Timeline[T] {
  entries : Array[(String, String, Double, T)]
  pending : Array[(String, String, Double, T)]
  mut resource_limit : Double
  mut resources : Int32
}

///|
fn[T] Timeline::new() -> Timeline[T] {
  { entries: [], pending: [], resource_limit: 250.0, resources: 0, }
}

///|
fn[T] Timeline::add(
  self : Timeline[T],
  kind : String,
  name : String,
  time : Double,
  handle : T,
) -> Bool {
  let entry = (kind, name, time, handle)
  if kind == "resource" {
    if !self.pending.is_empty() ||
      self.resources.to_double() >= self.resource_limit {
      self.pending.push(entry)
      return self.pending.length() == 1
    }
    self.resources += 1
  }
  self.entries.push(entry)
  false
}

///|
fn[T] Timeline::flush(self : Timeline[T]) -> Unit {
  for entry in self.pending {
    if self.resources.to_double() >= self.resource_limit {
      break
    }
    self.entries.push(entry)
    self.resources += 1
  }
  self.pending.clear()
}

///|
fn[T] Timeline::clear(
  self : Timeline[T],
  kind : String,
  by_name : Bool,
  name : String,
) -> Unit {
  let mut keep = 0
  for entry in self.entries {
    if entry.0 == kind && (!by_name || entry.1 == name) {
      if entry.0 == "resource" {
        self.resources -= 1
      }
    } else {
      self.entries[keep] = entry
      keep += 1
    }
  }
  while self.entries.length() > keep {
    ignore(self.entries.pop())
  }
}

///|
fn[T] Timeline::last_mark(self : Timeline[T], name : String) -> Double {
  for i = self.entries.length() - 1; i >= 0; i = i - 1 {
    let entry = self.entries[i]
    if entry.0 == "mark" && entry.1 == name {
      return entry.2
    }
  }
  -1.0
}

///|
fn[T] Timeline::select(
  self : Timeline[T],
  by_kind : Bool,
  kind : String,
  by_name : Bool,
  name : String,
  emit : (T) -> Unit,
) -> Unit {
  // Index is the tiebreaker for two marks recorded at the same time.
  let indices : Array[Int32] = []
  for i, entry in self.entries {
    if (!by_kind || kind == entry.0) && (!by_name || name == entry.1) {
      indices.push(i)
    }
  }
  indices.sort_by((a, b) => {
    let order = self.entries[a].2.compare(self.entries[b].2)
    if order == 0 {
      a.compare(b)
    } else {
      order
    }
  })
  for index in indices {
    emit(self.entries[index].3)
  }
}

///|
fn transfer_size(cache : String, encoded : Double) -> Double {
  match cache {
    "local" => 0.0
    "validated" => 300.0
    _ => encoded + 300.0
  }
}

///|
extern "js" fn bind_timing(
  add : (String, String, Double, TimingHandle) -> Bool,
  clear : (String, Bool, String) -> Unit,
  select : (Bool, String, Bool, String, (TimingHandle) -> Unit) -> Unit,
  last_mark : (String) -> Double,
  resize : (Double) -> Unit,
  flush : () -> Unit,
  transfer_size : (String, Double) -> Double,
) -> Unit =
  #| (add, clear, select, lastMark, resize, flush, transferSize) => {
  #|   globalThis.__nodeMbt.webCore.timing = { add, clear, select, lastMark, resize, flush, transferSize };
  #| }

///|
fn install_timing() -> Unit {
  let timeline : Timeline[TimingHandle] = Timeline::new()
  bind_timing(
    (kind, name, time, handle) => timeline.add(kind, name, time, handle),
    (kind, by_name, name) => timeline.clear(kind, by_name, name),
    (by_kind, kind, by_name, name, emit) => {
      timeline.select(by_kind, kind, by_name, name, emit)
    },
    name => timeline.last_mark(name),
    limit => timeline.resource_limit = limit,
    () => timeline.flush(),
    transfer_size,
  )
}
