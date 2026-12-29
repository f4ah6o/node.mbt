///|
/// File iterators can be constructed ahead of time. Only the first read
/// acquires the lock and a reference to the descriptor. A writer acquires
/// both when constructed. Web readers share the same exclusive lock.
fn Handle::claim(self : Handle) -> Int32 {
  if self.web_locked {
    return -1
  }
  let fd = self.begin()
  self.web_locked = fd >= 0
  fd
}

///|
fn Handle::unlock(self : Handle) -> Bool {
  self.web_locked = false
  self.finish()
}

///|
priv enum IterPhase {
  Open
  Ending
  Done
  Failed
}

///|
/// Queued writes reserve a byte range on submission. Their positions are
/// consumed in order. Only successful bytes contribute to the result count.
priv struct FileCursor {
  mut position : Double
  mut remaining : Double
  block : Int32
  mut written : Double
  mut phase : IterPhase
  mut queued : Int32
}

///|
fn FileCursor::new(
  position : Double,
  limit : Double,
  block : Int32,
) -> FileCursor {
  { position, remaining: limit, block, written: 0.0, phase: Open, queued: 0, }
}

///|
fn FileCursor::next_size(self : FileCursor) -> Int32 {
  if self.remaining >= 0.0 && self.remaining < self.block.to_double() {
    self.remaining.to_int()
  } else {
    self.block
  }
}

///|
fn FileCursor::advance(self : FileCursor, count : Int32, read : Bool) -> Unit {
  if self.position >= 0.0 {
    self.position += count.to_double()
  }
  if read {
    if self.remaining >= 0.0 {
      self.remaining -= count.to_double()
    }
  } else {
    self.written += count.to_double()
  }
}

///|
fn FileCursor::status(self : FileCursor) -> String {
  match self.phase {
    Open => ""
    Ending => "closing"
    Done => "closed"
    Failed => "failed"
  }
}

///|
fn FileCursor::reserve(
  self : FileCursor,
  count : Double,
  sync : Bool,
) -> String {
  if !(self.phase is Open) {
    return self.status()
  }
  if sync && (self.queued != 0 || count > self.block.to_double()) {
    return "busy"
  }
  if self.remaining >= 0.0 {
    if count > self.remaining {
      return "limit"
    }
    self.remaining -= count
  }
  if !sync {
    self.queued += 1
  }
  ""
}

///|
/// Even a rejected async write consumes its reservation. Leave the position
/// at the next range, accounting for any partial writes already recorded.
fn FileCursor::reject(
  self : FileCursor,
  reserved : Double,
  before : Double,
) -> Unit {
  if self.position >= 0.0 {
    self.position += reserved - (self.written - before)
  }
}

///|
fn FileCursor::restore(self : FileCursor, count : Double) -> Unit {
  if self.remaining >= 0.0 {
    self.remaining += count
  }
}

///|
/// End waits for all earlier writes. A detached close or fail must not
/// release the descriptor while the worker is still using it.
fn FileCursor::end(self : FileCursor, sync : Bool) -> String {
  if !(self.phase is Open) {
    return self.status()
  }
  if self.queued > 0 {
    if sync {
      return "busy"
    }
    self.phase = Ending
    return "wait"
  }
  self.phase = Done
  "finish"
}

///|
fn FileCursor::fail(self : FileCursor) -> Bool {
  if self.phase is Done || self.phase is Failed {
    return false
  }
  self.phase = Failed
  true
}

///|
fn FileCursor::settle(self : FileCursor) -> Bool {
  if self.queued > 0 {
    self.queued -= 1
  }
  if self.queued > 0 {
    return false
  }
  match self.phase {
    Ending => {
      self.phase = Done
      true
    }
    Failed => true
    _ => false
  }
}

///|
extern "js" fn bind_file_iter(
  claim : (Handle) -> Int32,
  unlock : (Handle) -> Bool,
  create : (Double, Double, Int32) -> FileCursor,
  amount : (FileCursor) -> Int32,
  advance : (FileCursor, Int32, Bool) -> Unit,
  position : (FileCursor) -> Double,
  remaining : (FileCursor) -> Double,
  written : (FileCursor) -> Double,
  status : (FileCursor) -> String,
  reserve : (FileCursor, Double, Bool) -> String,
  reject : (FileCursor, Double, Double) -> Unit,
  restore : (FileCursor, Double) -> Unit,
  end_ : (FileCursor, Bool) -> String,
  fail : (FileCursor) -> Bool,
  settle : (FileCursor) -> Bool,
  idle : (FileCursor) -> Bool,
) -> Unit =
  #| (claim, unlock, create, amount, advance, position, remaining, written, status,
  #|  reserve, reject, restore, end, fail, settle, idle) => {
  #|   globalThis.__nodeMbt.fsIterCore = {
  #|     claim, unlock, create, amount, advance, position, remaining, written, status,
  #|     reserve, reject, restore, end, fail, settle, idle
  #|   };
  #| }

///|
fn install_file_iter() -> Unit {
  bind_file_iter(
    Handle::claim,
    Handle::unlock,
    FileCursor::new,
    FileCursor::next_size,
    FileCursor::advance,
    c => c.position,
    c => c.remaining,
    c => c.written,
    FileCursor::status,
    FileCursor::reserve,
    FileCursor::reject,
    FileCursor::restore,
    FileCursor::end,
    FileCursor::fail,
    FileCursor::settle,
    c => c.queued == 0,
  )
}
