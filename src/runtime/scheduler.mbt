///|
/// Timers and next ticks retain real JavaScript callbacks. In particular they
/// need not be serializable, and may capture a cyclic graph of guest objects.
priv struct Task {
  run : () -> Unit
  mut referenced : Bool
}

///|
priv struct Scheduler {
  ticks : @queue.Queue[() -> Unit]
  check : @queue.Queue[Int]
  ready : @queue.Queue[Int]
  timers : @priority_queue.PriorityQueue[(Double, Int)]
  tasks : Map[Int, Task]
  mut sequence : Int
  mut refs : Int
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
  }
}

///|
fn Scheduler::schedule(
  self : Scheduler,
  run : () -> Unit,
  deadline : Double,
  referenced : Bool,
) -> Int {
  self.sequence += 1
  let id = self.sequence
  self.tasks[id] = { run, referenced }
  if referenced {
    self.refs += 1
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
fn Scheduler::set_ref(self : Scheduler, id : Int, referenced : Bool) -> Unit {
  if self.tasks.get(id) is Some(task) && task.referenced != referenced {
    task.referenced = referenced
    self.refs += if referenced { 1 } else { -1 }
  }
}

///|
fn Scheduler::remove(self : Scheduler, id : Int) -> Task? {
  let removed = self.tasks.remove_and_get(id)
  if removed is Some(task) && task.referenced {
    self.refs -= 1
  }
  removed
}

///|
fn Scheduler::dispatch(self : Scheduler, queue : @queue.Queue[Int]) -> Unit {
  if queue.pop() is Some(id) && self.remove(id) is Some(task) {
    (task.run)()
  }
}

///|
fn Scheduler::delay(self : Scheduler, now : Double) -> Int {
  if !self.check.is_empty() {
    return 0
  }
  while self.timers.peek() is Some((key, seq)) {
    if self.tasks.contains(-seq) {
      return ((-key - now).ceil().clamp(min=0.0, max=2147483647.0)).to_int()
    }
    ignore(self.timers.pop())
  }
  -1
}

///|
fn Scheduler::due(self : Scheduler, now : Double) -> Int {
  while self.timers.peek() is Some((key, seq)) && -key <= now {
    ignore(self.timers.pop())
    if self.tasks.contains(-seq) {
      self.ready.push(-seq)
    }
  }
  self.ready.length()
}

///|
extern "js" fn publish_scheduler(
  enqueue : (() -> Unit) -> Unit,
  ticks : () -> Unit,
  needs_ticks : () -> Bool,
  schedule : (() -> Unit, Double, Bool) -> Int,
  reference : (Int, Bool) -> Unit,
  cancel : (Int) -> Unit,
  has_refs : () -> Bool,
  delay : (Double) -> Int,
  check : () -> Int,
  immediate : () -> Unit,
  due : (Double) -> Int,
  timer : () -> Unit,
) -> Unit =
  #| (enqueue,ticks,needsTicks,schedule,reference,cancel,hasRefs,delay,beginCheck,immediate,due,timer) => {
  #|   const R = globalThis.__nodeMbt;
  #|   Object.assign(R, {enqueue,ticks,needsTicks,schedule,reference,cancel,hasRefs,beginCheck,immediate,timer,
  #|     delay: () => delay(R.host.now()), beginTimers: () => due(R.host.now())});
  #| }

///|
fn install_scheduler() -> Unit {
  let s = Scheduler::new()
  publish_scheduler(
    cb => s.ticks.push(cb),
    () => {
      while s.ticks.pop() is Some(cb) {
        cb()
      }
    },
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
  )
}
