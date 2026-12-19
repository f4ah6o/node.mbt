///|
/// A source batch has a bounded number of views. A producer's queue is
/// separately bounded by bytes. Keep the accepted byte length alongside
/// each item because a JS view can shrink, detach or grow after acceptance.
priv struct IterQueue {
  entries : @deque.Deque[Value]
  weights : @deque.Deque[Double]
  policy : String
  budget : Double
  mut used : Double
  mut accepted : Double
  mut closing : Bool
  mut closed : Bool
  mut failed : Bool
}

///|
fn IterQueue::new(budget : Double, policy : String) -> IterQueue {
  {
    entries: @deque.Deque([]),
    weights: @deque.Deque([]),
    budget,
    policy,
    used: 0,
    accepted: 0,
    closing: false,
    closed: false,
    failed: false,
  }
}

///|
fn IterQueue::capacity(self : IterQueue) -> Int32 {
  if self.closing || self.closed {
    -1
  } else if self.used < self.budget {
    1
  } else {
    0
  }
}

///|
fn IterQueue::take(self : IterQueue) -> Value {
  if self.entries.is_empty() {
    return empty_read()
  }
  self.used -= self.weights.remove(0)
  if self.entries.length() == 1 {
    self.used = 0
  }
  self.entries.remove(0)
}

///|
/// A write is atomic, including all chunks of writev. The budget is checked
/// before the write, so a single oversized value can always make progress.
/// Requests admitted before end() can still be promoted while closing.
fn IterQueue::offer(
  self : IterQueue,
  item : Value,
  weight : Double,
  pending : Int32,
  promoting : Bool,
) -> String {
  if self.closed || (self.closing && !promoting) {
    return "closed"
  }
  if weight == 0 {
    return "empty"
  }
  if self.used >= self.budget {
    match self.policy {
      "drop-newest" => {
        self.accepted += weight
        return "drop"
      }
      "drop-oldest" =>
        while self.used >= self.budget {
          ignore(self.take())
        }
      "strict" if pending > 0 && !promoting => return "overflow"
      _ => return "wait"
    }
  }
  self.entries.push_back(item)
  self.weights.push_back(weight)
  self.used += weight
  self.accepted += weight
  "accept"
}

///|
/// Outstanding data is acknowledged by reading the terminal result. The
/// final data batch alone does not acknowledge an asynchronous end().
fn IterQueue::finish(
  self : IterQueue,
  pending : Int32,
  acknowledged : Bool,
) -> Double {
  if self.failed {
    return -1
  }
  if self.closed {
    return self.accepted
  }
  if pending > 0 || !self.entries.is_empty() || (self.closing && !acknowledged) {
    self.closing = true
    return -1
  }
  self.closing = true
  self.closed = true
  self.accepted
}

///|
fn IterQueue::fail(self : IterQueue) -> Bool {
  if self.closed {
    return false
  }
  self.closed = true
  self.failed = true
  self.used = 0
  self.entries.clear()
  self.weights.clear()
  true
}

///|
extern "js" fn iter_queue_api(
  capacity : () -> Int32,
  count : () -> Int32,
  room : () -> Bool,
  offer : (Value, Double, Int32, Bool) -> String,
  take : () -> Value,
  finish : (Int32, Bool) -> Double,
  fail : () -> Bool,
) -> Value =
  #| (capacity, count, room, offer, take, finish, fail) =>
  #|   ({ capacity, count, room, offer, take, finish, fail })

///|
fn iter_queue(budget : Double, policy : String) -> Value {
  let queue = IterQueue::new(budget, policy)
  iter_queue_api(
    () => queue.capacity(),
    () => queue.entries.length(),
    () => !queue.closed && queue.used < queue.budget,
    (entry, size, pending, promoting) => {
      queue.offer(entry, size, pending, promoting)
    },
    () => queue.take(),
    (pending, acknowledged) => queue.finish(pending, acknowledged),
    () => queue.fail(),
  )
}

///|
fn iter_batch_end(start : Int32, length : Int32) -> Int32 {
  if length - start > 128 {
    start + 128
  } else {
    length
  }
}

///|
fn iter_limit(limit : Double) -> (Double) -> Double {
  let mut total = 0.0
  fn(length) {
    total += length
    if total > limit {
      -total
    } else {
      total
    }
  }
}

///|
extern "js" fn bind_iter(
  queue : (Double, String) -> Value,
  batch_end : (Int32, Int32) -> Int32,
  limit : (Double) -> (Double) -> Double,
) -> Unit =
  #| (queue, batchEnd, limit) => {
  #|   globalThis.__nodeMbt.iterCore = { queue, batchEnd, limit };
  #| }

///|
fn install_iter() -> Unit {
  bind_iter(iter_queue, iter_batch_end, iter_limit)
}
