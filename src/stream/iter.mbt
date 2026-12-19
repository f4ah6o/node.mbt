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
  mut first : Double
  mut dropped : Bool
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
    first: 0,
    dropped: false,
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
  self.first += 1
  if self.entries.length() == 1 {
    self.used = 0
  }
  if self.used < self.budget {
    self.dropped = false
  }
  self.entries.remove(0)
}

///|
/// Strict writers may queue one write. The classic writable adapter uses
/// the same rule when write() returns false and no drain has arrived.
fn iter_pressure(policy : String, pending : Int32) -> String {
  match policy {
    "drop-newest" => "drop"
    "drop-oldest" => "trim"
    "strict" if pending > 0 => "overflow"
    _ => "wait"
  }
}

///|
/// A shared source is pulled only on demand. In drop-newest mode a single
/// discarded read must stop further pulls until a consumer frees space.
/// Otherwise an infinite source would keep running while readers stall.
fn IterQueue::share_action(self : IterQueue) -> String {
  if self.closing || self.closed {
    return "wait"
  }
  if self.used < self.budget {
    return "read"
  }
  match self.policy {
    "strict" => "overflow"
    "drop-oldest" => "read"
    "drop-newest" if !self.dropped => "read"
    _ => "wait"
  }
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
    match iter_pressure(self.policy, if promoting { 0 } else { pending }) {
      "drop" => {
        self.dropped = true
        self.accepted += weight
        return "drop"
      }
      "trim" =>
        while self.used >= self.budget {
          ignore(self.take())
        }
      action => return action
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
/// Each broadcast consumer owns a monotonic read position. Removing an
/// entry does not require renumbering every live cursor, including one
/// that has fallen behind while drop-oldest was active.
fn IterQueue::lookup(self : IterQueue, index : Double) -> Value {
  let offset = index - self.first
  if offset < 0 || offset >= self.entries.length().to_double() {
    empty_read()
  } else {
    self.entries[offset.to_int()]
  }
}

///|
fn IterQueue::trim(self : IterQueue, positions : FixedArray[Double]) -> Unit {
  if positions.length() == 0 {
    return
  }
  let mut minimum = positions[0]
  for position in positions {
    if position < minimum {
      minimum = position
    }
  }
  while self.first < minimum && !self.entries.is_empty() {
    ignore(self.take())
  }
}

///|
/// Broadcast retains unread entries for late subscribers. Existing readers
/// acknowledge EOF independently, including readers of an empty stream.
fn IterQueue::end_broadcast(
  self : IterQueue,
  pending : Int32,
  subscribers : Int32,
) -> Double {
  if self.failed {
    return -1
  }
  self.closing = true
  if !self.closed && (pending > 0 || subscribers > 0) {
    return -1
  }
  self.closed = true
  self.accepted
}

///|
/// Split large batches only on chunk boundaries. A single oversized view
/// must still progress even when the configured budget is just one byte.
fn iter_budget_end(
  lengths : FixedArray[Double],
  start : Int32,
  budget : Double,
) -> Int32 {
  let mut index = start
  let mut total = 0.0
  while index < lengths.length() && total < budget {
    total += lengths[index]
    index += 1
  }
  index
}

///|
fn IterQueue::source_batch_end(
  self : IterQueue,
  lengths : FixedArray[Double],
  start : Int32,
) -> Int32 {
  if self.policy == "drop-oldest" {
    iter_budget_end(lengths, start, self.budget)
  } else {
    lengths.length()
  }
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
  first : () -> Double,
  lookup : (Double) -> Value,
  trim : (FixedArray[Double]) -> Unit,
  end_broadcast : (Int32, Int32) -> Double,
  share_action : () -> String,
  source_batch_end : (FixedArray[Double], Int32) -> Int32,
) -> Value =
  #| (capacity, count, room, offer, take, finish, fail, first, lookup, trim, endBroadcast,
  #|  shareAction, sourceBatchEnd) => ({
  #|    capacity, count, room, offer, take, finish, fail, first, lookup, trim, endBroadcast,
  #|    shareAction, sourceBatchEnd
  #|  })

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
    () => queue.first,
    position => queue.lookup(position),
    positions => queue.trim(positions),
    (pending, subscribers) => queue.end_broadcast(pending, subscribers),
    () => queue.share_action(),
    (sizes, start) => queue.source_batch_end(sizes, start),
  )
}

///|
const ITER_BATCH_SIZE : Int32 = 128

///|
fn iter_batch_end(start : Int32, length : Int32) -> Int32 {
  if length - start > ITER_BATCH_SIZE {
    start + ITER_BATCH_SIZE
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
  pressure : (String, Int32) -> String,
  batch_size : Int32,
) -> Unit =
  #| (queue, batchEnd, limit, pressure, batchSize) => {
  #|   globalThis.__nodeMbt.iterCore = { queue, batchEnd, limit, pressure, batchSize };
  #| }

///|
fn install_iter() -> Unit {
  bind_iter(
    iter_queue,
    iter_batch_end,
    iter_limit,
    iter_pressure,
    ITER_BATCH_SIZE,
  )
}
