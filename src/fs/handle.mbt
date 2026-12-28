///|
/// A close request prevents acquisition by a new owner. Methods on the
/// existing handle can still use its descriptor until the last ref drops.
priv enum HandlePhase {
  Available
  Draining
  Released
  Closed
  Transferred
}

///|
priv struct Handle {
  fd : Int32
  mut phase : HandlePhase
  mut pending : Int32
  mut streams : Int32
  mut web_locked : Bool
}

///|
fn Handle::new(fd : Int32) -> Handle {
  { fd, phase: Available, pending: 0, streams: 0, web_locked: false, }
}

///|
fn Handle::number(self : Handle) -> Int32 {
  match self.phase {
    Available | Draining => self.fd
    _ => -1
  }
}

///|
fn Handle::begin(self : Handle) -> Int32 {
  match self.phase {
    Available => {
      self.pending += 1
      self.fd
    }
    _ => -1
  }
}

///|
/// An attached stream may have pending writes in its JS queue before the
/// first native request starts. Those writes must drain before close.
fn Handle::retain(self : Handle) -> Int32 {
  if self.phase is Draining && (self.pending > 0 || self.streams > 0) {
    self.pending += 1
    self.fd
  } else {
    self.begin()
  }
}

///|
fn Handle::drained(self : Handle) -> Bool {
  self.pending == 0 && self.streams == 0 && self.phase is Draining
}

///|
fn Handle::finish(self : Handle) -> Bool {
  if self.pending == 0 {
    return false
  }
  self.pending -= 1
  self.drained()
}

///|
fn Handle::close(self : Handle) -> Bool {
  if self.phase is Available {
    self.phase = Draining
  }
  self.pending != 0 || self.streams != 0
}

///|
fn Handle::release(self : Handle) -> Int32 {
  if self.drained() {
    self.phase = Released
    self.fd
  } else {
    -1
  }
}

///|
fn Handle::web_status(self : Handle) -> String {
  match self.phase {
    Draining => "closing"
    Available => if self.web_locked { "locked" } else { "" }
    _ => "closed"
  }
}

///|
/// Acquiring the lock precedes option access. A failed conversion leaves
/// the handle locked, and user-defined getters cannot attach another stream.
fn Handle::web_lock(self : Handle) -> String {
  let status = self.web_status()
  if status == "" {
    self.web_locked = true
  }
  status
}

///|
fn Handle::transfer_status(self : Handle) -> String {
  match self.phase {
    Available if self.pending == 0 && self.streams == 0 => "ready"
    Closed => "closed"
    Transferred => "transferred"
    _ => "busy"
  }
}

///|
fn Handle::stream(self : Handle, attached : Bool) -> Unit {
  if attached {
    self.streams += 1
  } else if self.streams > 0 {
    self.streams -= 1
  }
}

///|
extern "js" fn bind_handle(
  create : (Int32) -> Handle,
  number : (Handle) -> Int32,
  begin : (Handle) -> Int32,
  retain : (Handle) -> Int32,
  finish : (Handle) -> Bool,
  close : (Handle) -> Bool,
  release : (Handle) -> Int32,
  web_status : (Handle) -> String,
  web_lock : (Handle) -> String,
  closed : (Handle) -> Unit,
  stream : (Handle, Bool) -> Bool,
  transfer_status : (Handle) -> String,
  detach : (Handle) -> Unit,
) -> Unit =
  #| (create, number, begin, retain, finish, close, release, webStatus, webLock, closed, stream, transferStatus, detach) => {
  #|   globalThis.__nodeMbt.fsHandleCore = {
  #|     create, number, begin, retain, finish, close, release, webStatus, webLock, closed, stream, transferStatus, detach
  #|   };
  #| }

///|
fn install_handle() -> Unit {
  bind_handle(
    Handle::new,
    Handle::number,
    Handle::begin,
    Handle::retain,
    Handle::finish,
    Handle::close,
    Handle::release,
    Handle::web_status,
    Handle::web_lock,
    h => h.phase = Closed,
    (handle, attach) => {
      handle.stream(attach)
      handle.drained()
    },
    Handle::transfer_status,
    h => h.phase = Transferred,
  )
}
