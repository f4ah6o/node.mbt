///|
/// Node serializes concurrent asynchronous reads on one directory. A close
/// waits for earlier reads but blocks new ones. A synchronous call cannot
/// wait on the JS thread for a pending callback.
priv struct Directory {
  tasks : @queue.Queue[() -> Unit]
  mut busy : Bool
  mut closing : Bool
}

///|
fn Directory::new() -> Directory {
  { tasks: @queue.Queue([]), busy: false, closing: false, }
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
  match self.tasks.pop() {
    None => self.busy = false
    Some(run) => run()
  }
}

///|
extern "js" fn bind_dir(
  create : () -> Directory,
  reserve : (Directory, Bool, Bool, () -> Unit) -> String,
  finish : (Directory) -> Unit,
) -> Unit =
  #| (create, reserve, finish) => {
  #|   globalThis.__nodeMbt.fsDirCore = { create, reserve, finish };
  #| }

///|
fn install_dir() -> Unit {
  bind_dir(Directory::new, Directory::reserve, Directory::finish)
}
