///|
/// Node serializes concurrent asynchronous reads on one directory. A close
/// waits for earlier reads but blocks new ones. A synchronous call cannot
/// wait on the JS thread for a pending callback.
priv struct Directory {
  tasks : @queue.Queue[() -> Unit]
  mut busy : Bool
  mut closing : Bool
  mut draining : Bool
}

///|
fn Directory::new() -> Directory {
  { tasks: @queue.Queue([]), busy: false, closing: false, draining: false, }
}

///|
fn Directory::reserve(
  self : Directory,
  close : Bool,
  sync : Bool,
  run : () -> Unit,
) -> String {
  if self.closing {
    return "closed"
  }
  if self.busy && sync {
    return "busy"
  }
  if close {
    self.closing = true
  }
  if self.busy {
    self.tasks.push(run)
    return "queued"
  }
  self.busy = true
  "ready"
}

///|
fn Directory::finish(self : Directory) -> Unit {
  self.busy = false
  // A buffered entry can complete a queued request synchronously. Drain
  // the next ready requests without growing the JS stack for each one.
  if self.draining {
    return
  }
  self.draining = true
  while !self.busy {
    match self.tasks.pop() {
      None => break
      Some(run) => {
        self.busy = true
        run()
      }
    }
  }
  self.draining = false
}

///|
/// Child cursors and buffered Dirents use independent FIFOs. Keep both
/// kinds of JS objects opaque while retaining the cursor until close.
#external
priv type DirectoryItem

///|
extern "js" fn bind_dir(
  create : () -> Directory,
  reserve : (Directory, Bool, Bool, () -> Unit) -> String,
  finish : (Directory) -> Unit,
  closed : (Directory) -> Bool,
  queue : () -> @queue.Queue[DirectoryItem],
  push : (@queue.Queue[DirectoryItem], DirectoryItem) -> Unit,
  has : (@queue.Queue[DirectoryItem]) -> Bool,
  pop : (@queue.Queue[DirectoryItem]) -> DirectoryItem,
) -> Unit =
  #| (create, reserve, finish, closed, queue, push, has, pop) => {
  #|   const take = items => has(items) ? pop(items) : undefined;
  #|   globalThis.__nodeMbt.fsDirCore = { create, reserve, finish, closed, queue, push, has, take };
  #| }

///|
fn install_dir() -> Unit {
  bind_dir(
    Directory::new,
    Directory::reserve,
    Directory::finish,
    dir => dir.closing,
    () => @queue.Queue([]),
    (items, value) => items.push(value),
    items => !items.is_empty(),
    items => items.unsafe_pop(),
  )
}
