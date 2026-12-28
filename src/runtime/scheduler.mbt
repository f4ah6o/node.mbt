///|
/// Timers and next ticks retain real JavaScript callbacks. In particular they
/// need not be serializable, and may capture a cyclic graph of guest objects.
priv struct Task {
  run : () -> Unit
  mut referenced : Bool
  immediate : Bool
}

///|
priv struct Tick {
  mut run : (() -> Unit)?
}

///|
priv struct Scheduler {
  ticks : @queue.Queue[Tick]
  check : @queue.Queue[Int32]
  ready : @queue.Queue[Int32]
  timers : @priority_queue.PriorityQueue[(Double, Int32)]
  tasks : Map[Int32, Task]
  mut sequence : Int32
  mut refs : Int32
  mut immediate_refs : Int32
  mut warned_nan : Bool
  mut warned_negative : Bool
}

///|
fn Scheduler::enqueue(self : Scheduler, run : () -> Unit) -> Unit {
  self.ticks.push({ run: Some(run) })
}

///|
fn Scheduler::drain(self : Scheduler) -> Unit {
  while self.ticks.pop() is Some(tick) {
    // Queue.pop may keep the old slot until a later push. Drop the
    // closure before it runs, even when the callback itself throws.
    if tick.run is Some(callback) {
      tick.run = None
      callback()
    }
  }
}

///|
fn Scheduler::new() -> Scheduler {
  {
    ticks: @queue.Queue([]),
    check: @queue.Queue([]),
    ready: @queue.Queue([]),
    timers: @priority_queue.PriorityQueue([]),
    tasks: {},
    sequence: 0,
    refs: 0,
    immediate_refs: 0,
    warned_nan: false,
    warned_negative: false,
  }
}

///|
/// Preserve fractional delays on the handle. Only scheduling rounds them.
/// Overflow is reported each time. NaN and negative values are reported
/// independently, once per event loop, across both timer interfaces.
fn Scheduler::duration_warning(self : Scheduler, delay : Double) -> String {
  if delay > 2147483647.0 {
    "TimeoutOverflowWarning"
  } else if delay < 0.0 && !self.warned_negative {
    self.warned_negative = true
    "TimeoutNegativeWarning"
  } else if delay.is_nan() && !self.warned_nan {
    self.warned_nan = true
    "TimeoutNaNWarning"
  } else {
    ""
  }
}

///|
fn Scheduler::schedule(
  self : Scheduler,
  run : () -> Unit,
  deadline : Double,
  referenced : Bool,
) -> Int32 {
  self.sequence += 1
  let id = self.sequence
  let immediate = deadline < 0.0
  self.tasks[id] = { run, referenced, immediate, }
  if referenced {
    self.refs += 1
    if immediate {
      self.immediate_refs += 1
    }
  }
  if deadline < 0.0 {
    self.check.push(id)
  } else {
    // Reverse both keys: priority_queue is a max heap. Equal deadlines
    // remain FIFO, even if some of the earlier handles were cancelled.
    self.timers.push((-deadline, -id))
  }
  id
}

///|
fn Scheduler::set_ref(self : Scheduler, id : Int32, referenced : Bool) -> Unit {
  if self.tasks.get(id) is Some(task) && task.referenced != referenced {
    task.referenced = referenced
    let delta = if referenced { 1 } else { -1 }
    self.refs += delta
    if task.immediate {
      self.immediate_refs += delta
    }
  }
}

///|
fn Scheduler::remove(self : Scheduler, id : Int32) -> Task? {
  let removed = self.tasks.remove_and_get(id)
  if removed is Some(task) && task.referenced {
    self.refs -= 1
    if task.immediate {
      self.immediate_refs -= 1
    }
  }
  removed
}

///|
fn Scheduler::dispatch(self : Scheduler, queue : @queue.Queue[Int32]) -> Unit {
  if queue.pop() is Some(id) && self.remove(id) is Some(task) {
    (task.run)()
  }
}

///|
fn Scheduler::delay(self : Scheduler, now : Double) -> Int32 {
  if !self.check.is_empty() {
    return 0
  }
  while self.timers.peek() is Some((key, seq)) {
    if self.tasks.contains(-seq) {
      return (-key - now).ceil().clamp(min=0.0, max=2147483647.0).to_int()
    }
    ignore(self.timers.pop())
  }
  -1
}

///|
fn Scheduler::due(self : Scheduler, now : Double) -> Int32 {
  while self.timers.peek() is Some((key, seq)) && -key <= now {
    ignore(self.timers.pop())
    if self.tasks.contains(-seq) {
      self.ready.push(-seq)
    }
  }
  self.ready.length()
}

///|
/// The priority queue can still hold cancelled entries. Count only live
/// tasks whose handles currently keep the loop alive.
fn Scheduler::count_immediates(self : Scheduler) -> Int32 {
  self.immediate_refs
}

///|
extern "js" fn publish_scheduler(
  enqueue : (() -> Unit) -> Unit,
  ticks : () -> Unit,
  needs_ticks : () -> Bool,
  schedule : (() -> Unit, Double, Bool) -> Int32,
  reference : (Int32, Bool) -> Unit,
  cancel : (Int32) -> Unit,
  has_refs : () -> Bool,
  delay : (Double) -> Int32,
  check : () -> Int32,
  immediate : () -> Unit,
  due : (Double) -> Int32,
  timer : () -> Unit,
  refs : () -> Int32,
  immediate_refs : () -> Int32,
  duration_warning : (Double) -> String,
) -> Unit =
  #| (enqueue,ticks,needsTicks,schedule,reference,cancel,hasRefs,delay,beginCheck,immediate,due,timer,refs,immediateRefs,durationWarning) => {
  #|   const R = globalThis.__nodeMbt;
  #|   Object.assign(R, {enqueue,ticks,needsTicks,schedule,reference,cancel,hasRefs,beginCheck,immediate,timer,
  #|     refs, immediateRefs, durationWarning, delay: () => delay(R.host.now()), beginTimers: () => due(R.host.now())});
  #| }

///|
fn install_scheduler() -> Unit {
  let s = Scheduler::new()
  publish_scheduler(
    cb => s.enqueue(cb),
    () => s.drain(),
    () => !s.ticks.is_empty(),
    (cb, time, referenced) => s.schedule(cb, time, referenced),
    (id, ref_) => s.set_ref(id, ref_),
    id => ignore(s.remove(id)),
    () => s.refs > 0,
    now => s.delay(now),
    () => s.check.length(),
    () => s.dispatch(s.check),
    now => s.due(now),
    () => s.dispatch(s.ready),
    () => s.refs,
    () => s.count_immediates(),
    delay => s.duration_warning(delay),
  )
}

///|
test "a consumed tick releases its callback before reentrant scheduling" {
  let s = Scheduler::new()
  let events : Array[Int] = []
  let slot : Tick = { run: None }
  slot.run = Some(() => {
    assert_true(slot.run is None) catch { _ => abort("tick retained") }
    events.push(1)
    s.enqueue(() => events.push(3))
  })
  s.ticks.push(slot)
  s.enqueue(() => events.push(2))
  s.drain()
  assert_eq(events, [1, 2, 3])
  assert_true(s.ticks.is_empty())
}

///|
test "cancelled and unreferenced resources disappear from loop counts" {
  let s = Scheduler::new()
  let a = s.schedule(() => (), -1.0, true)
  let b = s.schedule(() => (), 7.0, true)
  assert_eq(s.count_immediates(), 1)
  s.set_ref(a, false)
  assert_eq(s.count_immediates(), 0)
  assert_eq(s.refs, 1)
  ignore(s.remove(b))
  assert_eq(s.refs, 0)
}

///|
test "duration warning suppression is shared within a loop only" {
  let s = Scheduler::new()
  assert_eq(s.duration_warning(0.0), "")
  assert_eq(s.duration_warning(0.75), "")
  assert_eq(s.duration_warning(-1.0), "TimeoutNegativeWarning")
  assert_eq(s.duration_warning(-3.0), "")
  assert_eq(s.duration_warning(0.0 / 0.0), "TimeoutNaNWarning")
  assert_eq(s.duration_warning(0.0 / 0.0), "")
  assert_eq(s.duration_warning(2147483647.0), "")
  assert_eq(s.duration_warning(2147483648.0), "TimeoutOverflowWarning")
  assert_eq(s.duration_warning(2147483649.0), "TimeoutOverflowWarning")
  assert_eq(Scheduler::new().duration_warning(-1.0), "TimeoutNegativeWarning")
}
