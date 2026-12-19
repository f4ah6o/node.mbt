///|
/// New operations must stop as soon as close() is requested, while the
/// descriptor stays valid for earlier operations until they all complete.
priv enum HandlePhase {
  Available
  Draining
  Released
}

///|
priv struct Handle {
  fd : Int32
  mut phase : HandlePhase
  mut pending : Int32
  mut web_locked : Bool
}

///|
fn Handle::new(fd : Int32) -> Handle {
  { fd, phase: Available, pending: 0, web_locked: false, }
}

///|
fn Handle::number(self : Handle) -> Int32 {
  match self.phase {
    Released => -1
    _ => self.fd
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
fn Handle::finish(self : Handle) -> Bool {
  if self.pending == 0 {
    return false
  }
  self.pending -= 1
  self.pending == 0 && self.phase is Draining
}

///|
fn Handle::close(self : Handle) -> Bool {
  if self.phase is Available {
    self.phase = Draining
  }
  self.pending != 0
}

///|
fn Handle::release(self : Handle) -> Int32 {
  if self.pending == 0 && self.phase is Draining {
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
    Released => "closed"
    Available => if self.web_locked { "locked" } else { "" }
  }
}

///|
extern "js" fn bind_handle(
  create : (Int32) -> Handle,
  number : (Handle) -> Int32,
  begin : (Handle) -> Int32,
  finish : (Handle) -> Bool,
  close : (Handle) -> Bool,
  release : (Handle) -> Int32,
  web_status : (Handle) -> String,
  web_lock : (Handle) -> Unit,
) -> Unit =
  #| (create, number, begin, finish, close, release, webStatus, webLock) => {
  #|   globalThis.__nodeMbt.fsHandleCore = { create, number, begin, finish, close, release, webStatus, webLock };
  #| }

///|
fn install_handle() -> Unit {
  bind_handle(
    Handle::new,
    Handle::number,
    Handle::begin,
    Handle::finish,
    Handle::close,
    Handle::release,
    Handle::web_status,
    h => h.web_locked = true,
  )
}
