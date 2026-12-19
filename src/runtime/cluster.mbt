///|
/// IPC disconnect and process exit are independent events. Resources owned
/// by the primary are released as soon as a worker can no longer take work.
priv struct ClusterState {
  mut next_id : Int32
  mut sequence : Int32
  active : Map[Int32, Bool]
}

///|
fn ClusterState::new() -> ClusterState {
  { next_id: 0, sequence: 0, active: {}, }
}

///|
fn ClusterState::allocate(self : ClusterState) -> Int32 {
  self.next_id += 1
  self.active[self.next_id] = true
  self.next_id
}

///|
fn ClusterState::forget(self : ClusterState, id : Int32) -> Bool {
  if !self.active.contains(id) {
    return false
  }
  self.active.remove(id)
  self.active.is_empty()
}

///|
fn ClusterState::issue(self : ClusterState) -> Int32 {
  let id = self.sequence
  self.sequence += 1
  id
}

///|
fn worker_transition(current : String, action : String) -> String {
  match (current, action) {
    (_, "exit") => "dead"
    ("dead", _) => "dead"
    (_, "disconnect") => "disconnected"
    ("disconnected", _) => "disconnected"
    ("none", "online") => "online"
    ("online", "listening") => "listening"
    (_, "drain") => "disconnecting"
    _ => current
  }
}

///|
/// Allow at most one outstanding descriptor per worker and listener. A
/// generation distinguishes a new listener from an old entry still queued.
priv struct RoundRobin {
  queue : @queue.Queue[(Int32, Int32)]
  ready : Map[Int32, Int32]
  mut serial : Int32
}

///|
fn RoundRobin::new() -> RoundRobin {
  { queue: @queue.Queue([]), ready: {}, serial: 0, }
}

///|
fn RoundRobin::offer(self : RoundRobin, id : Int32) -> Unit {
  if !self.ready.contains(id) {
    self.serial += 1
    self.ready[id] = self.serial
    self.queue.push((id, self.serial))
  }
}

///|
fn RoundRobin::take(self : RoundRobin) -> Int32 {
  while self.queue.pop() is Some((id, serial)) {
    if self.ready.get(id) == Some(serial) {
      self.ready.remove(id)
      return id
    }
  }
  0
}

///|
extern "js" fn expose_cluster(
  allocate : () -> Int32,
  forget : (Int32) -> Bool,
  issue : () -> Int32,
  transition : (String, String) -> String,
  create : () -> RoundRobin,
  offer : (RoundRobin, Int32) -> Unit,
  revoke : (RoundRobin, Int32) -> Unit,
  take : (RoundRobin) -> Int32,
) -> Unit =
  #| (allocate, forget, issue, transition, create, offer, revoke, take) => {
  #|   globalThis.__nodeMbt.cluster = { allocate, forget, issue, transition, create, offer, revoke, take };
  #| }

///|
fn install_cluster() -> Unit {
  let state = ClusterState::new()
  expose_cluster(
    () => state.allocate(),
    id => state.forget(id),
    () => state.issue(),
    worker_transition,
    RoundRobin::new,
    RoundRobin::offer,
    (pool, id) => pool.ready.remove(id),
    RoundRobin::take,
  )
}

///|
test "cluster hands connections to idle workers in FIFO order" {
  let pool = RoundRobin::new()
  pool.offer(1)
  pool.offer(2)
  pool.offer(1)
  assert_eq(pool.take(), 1)
  pool.offer(1)
  assert_eq(pool.take(), 2)
  pool.ready.remove(1)
  pool.offer(3)
  pool.offer(1)
  assert_eq(pool.take(), 3)
  assert_eq(pool.take(), 1)
  assert_eq(pool.take(), 0)
}

///|
test "cluster retires each worker once and never reuses a public id" {
  let state = ClusterState::new()
  assert_eq(state.allocate(), 1)
  assert_eq(state.allocate(), 2)
  assert_false(state.forget(1))
  assert_true(state.forget(2))
  assert_false(state.forget(2))
  assert_eq(state.allocate(), 3)
  assert_eq(state.issue(), 0)
  assert_eq(state.issue(), 1)
  assert_eq(worker_transition("dead", "online"), "dead")
  assert_eq(worker_transition("online", "drain"), "disconnecting")
  assert_eq(worker_transition("disconnected", "exit"), "dead")
}
