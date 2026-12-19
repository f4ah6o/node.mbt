///|
/// A leading call starts a window immediately. Flushing an empty window
/// does not clear it; expiration and explicit cancellation always do.
priv struct DebounceWindow {
  leading : Bool
  reject_previous : Bool
  mut open : Bool
  mut count : Int32
}

///|
fn debounce_window(leading : Bool, reject : Bool) -> DebounceWindow {
  { leading, reject_previous: reject, open: false, count: 0, }
}

///|
fn DebounceWindow::offer(self : DebounceWindow) -> String {
  let first = !self.open
  self.open = true
  if first && self.leading {
    return "invoke"
  }
  if self.reject_previous && self.count > 0 {
    return "replace"
  }
  self.count += 1
  "queue"
}

///|
fn DebounceWindow::close(self : DebounceWindow, flush : Bool) -> Bool {
  let pending = self.count > 0
  if !flush || pending {
    self.open = false
    self.count = 0
  }
  pending
}

///|
/// A fixed window begins with the first admitted call. A strict window
/// retains each start separately so that its quota expires independently.
/// Concurrency tracks unresolved calls even after the rate window expires.
priv struct ThrottleWindow {
  limit : Double
  interval : Double
  strict : Bool
  concurrency : Double
  max_pending : Double
  mut boundary : Double
  mut used : Int32
  mut running : Int32
  mut starts : Array[Double]
  mut cursor : Int32
}

///|
fn throttle_window(
  limit : Double,
  interval : Double,
  strict : Bool,
  concurrency : Double,
  max_pending : Double,
) -> ThrottleWindow {
  {
    limit,
    interval,
    strict,
    concurrency,
    max_pending,
    boundary: 0,
    used: 0,
    running: 0,
    starts: [],
    cursor: 0,
  }
}

///|
fn ThrottleWindow::reset(self : ThrottleWindow) -> Unit {
  self.used = 0
  self.boundary = 0
  self.starts.clear()
  self.cursor = 0
}

///|
/// A negative delay waits for a running operation to complete. A positive
/// delay is the next time-based opportunity to start a queued operation.
fn ThrottleWindow::wait(self : ThrottleWindow, now : Double) -> Double {
  if self.running.to_double() >= self.concurrency {
    return -1.0
  }
  if self.interval <= 0 {
    return 0.0
  }
  if self.strict {
    while self.cursor < self.starts.length() &&
          self.starts[self.cursor] + self.interval <= now {
      self.cursor += 1
    }
    if self.cursor == self.starts.length() {
      self.starts.clear()
      self.cursor = 0
    } else if self.cursor > 64 && self.cursor * 2 >= self.starts.length() {
      self.starts = self.starts[self.cursor:].to_owned()
      self.cursor = 0
    }
    if (self.starts.length() - self.cursor).to_double() >= self.limit {
      return self.starts[self.cursor] + self.interval - now
    }
  } else if now >= self.boundary {
    self.used = 0
  } else if self.used.to_double() >= self.limit {
    return self.boundary - now
  }
  0.0
}

///|
fn ThrottleWindow::begin(self : ThrottleWindow, now : Double) -> Unit {
  self.running += 1
  if self.interval > 0 {
    if self.strict {
      self.starts.push(now)
    } else {
      if self.used == 0 {
        self.boundary = now + self.interval
      }
      self.used += 1
    }
  }
}

///|
fn ThrottleWindow::offer(
  self : ThrottleWindow,
  now : Double,
  pending : Int32,
) -> String {
  if pending == 0 && self.wait(now) == 0 {
    "invoke"
  } else if pending.to_double() >= self.max_pending {
    "drop"
  } else {
    "queue"
  }
}

///|
extern "js" fn bind_limit(
  debounce : (Bool, Bool) -> DebounceWindow,
  offer : (DebounceWindow) -> String,
  close : (DebounceWindow, Bool) -> Bool,
  throttle : (Double, Double, Bool, Double, Double) -> ThrottleWindow,
  admit : (ThrottleWindow, Double, Int32) -> String,
  wait : (ThrottleWindow, Double) -> Double,
  begin : (ThrottleWindow, Double) -> Unit,
  finish : (ThrottleWindow) -> Unit,
  running : (ThrottleWindow) -> Int32,
  reset : (ThrottleWindow) -> Unit,
) -> Unit =
  #| (debounce, offer, close, throttle, admit, wait, begin, finish, running, reset) => {
  #|   globalThis.__nodeMbt.utilsCore.limit = { debounce, offer, close, throttle, admit, wait, begin, finish, running, reset };
  #| }

///|
fn install_limit() -> Unit {
  bind_limit(
    debounce_window,
    DebounceWindow::offer,
    DebounceWindow::close,
    throttle_window,
    ThrottleWindow::offer,
    ThrottleWindow::wait,
    ThrottleWindow::begin,
    window => window.running -= 1,
    window => window.running,
    ThrottleWindow::reset,
  )
}
