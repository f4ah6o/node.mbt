///|
/// Use a virtual clock dedicated to one MockTracker. Timer IDs break ties
/// at identical deadlines. JS retains the callbacks and argument objects.
priv struct VirtualTimer {
  mut due : Double
  period : Double
}

///|
priv struct MockClock {
  mut now : Double
  mut next_id : Int32
  timers : Map[Int32, VirtualTimer]
}

///|
fn mock_clock(now : Double) -> MockClock {
  { now, next_id: 1, timers: {}, }
}

///|
fn MockClock::schedule(
  self : MockClock,
  delay : Double,
  repeat : Bool,
) -> Int32 {
  let id = self.next_id
  self.next_id += 1
  self.timers[id] = {
    due: self.now + delay,
    period: if repeat {
      delay
    } else {
      0.0
    },
  }
  id
}

///|
fn MockClock::last(self : MockClock) -> Double {
  let mut last = self.now
  for _, timer in self.timers {
    if timer.due > last {
      last = timer.due
    }
  }
  last
}

///|
fn MockClock::pop(self : MockClock) -> Int32 {
  let mut first = 0
  let mut due = self.now
  for id, timer in self.timers {
    if timer.due < due || (timer.due == due && (first == 0 || first > id)) {
      first = id
      due = timer.due
    }
  }
  if self.timers.get(first) is Some(timer) {
    if timer.period > 0.0 {
      timer.due += timer.period
    } else {
      self.timers.remove(first)
    }
  }
  first
}

///|
extern "js" fn bind_clock(
  create : (Double) -> MockClock,
  read : (MockClock) -> Double,
  set : (MockClock, Double) -> Unit,
  schedule : (MockClock, Double, Bool) -> Int32,
  clear : (MockClock, Int32) -> Unit,
  last : (MockClock) -> Double,
  take : (MockClock) -> Int32,
) -> Unit =
  #| (create, read, set, schedule, clear, last, take) => {
  #|   globalThis.__nodeMbt.testCore.clock = { create, read, set, schedule, clear, last, take };
  #| }

///|
fn install_clock() -> Unit {
  bind_clock(
    mock_clock,
    clock => clock.now,
    (clock, now) => clock.now = now,
    MockClock::schedule,
    (clock, id) => clock.timers.remove(id),
    MockClock::last,
    MockClock::pop,
  )
}
