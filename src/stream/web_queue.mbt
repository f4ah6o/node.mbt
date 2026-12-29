///|
/// Web Streams measure backpressure in user-supplied units. Byte readers can
/// instead consume a prefix, leaving the original remainder at the head.
priv struct WebQueue {
  chunks : @deque.Deque[Value]
  costs : @deque.Deque[Double]
  high : Double
  mut weight : Double
}

///|
fn WebQueue::put(self : WebQueue, value : Value, cost : Double) -> Unit {
  self.chunks.push_back(value)
  self.costs.push_back(cost)
  self.weight += cost
}

///|
/// BYOB reads expose only complete elements. If a request cannot reach its
/// minimum yet, consume all available bytes and let the producer fill the tail.
/// Once the minimum is reachable leave any unaligned bytes for the next read.
fn WebQueue::byte_count(
  self : WebQueue,
  capacity : Int32,
  filled : Int32,
  minimum : Int32,
  unit : Int32,
) -> Int32 {
  let room = capacity - filled
  let available = if self.weight >= room.to_double() {
    room
  } else {
    self.weight.to_int()
  }
  let total = filled + available
  if total < minimum {
    available
  } else {
    available - total % unit
  }
}

///|
/// A producer can write a partial element directly into an outstanding view.
/// Preserve those bytes before returning ownership of its buffer to the reader.
fn WebQueue::return_tail(
  self : WebQueue,
  view : Value,
  filled : Int32,
  unit : Int32,
) -> Int32 {
  let tail = filled % unit
  if tail > 0 {
    self.chunks.push_front(slice(view, filled - tail, filled))
    self.costs.push_front(tail.to_double())
    self.weight += tail.to_double()
  }
  filled - tail
}

///|
fn WebQueue::take(self : WebQueue, limit : Int32) -> Value {
  if self.chunks.is_empty() {
    return empty_read()
  }
  let value = self.chunks[0]
  if limit > 0 && size(value) > limit {
    self.chunks[0] = slice(value, limit, size(value))
    self.costs[0] = self.costs[0] - limit.to_double()
    self.weight -= limit.to_double()
    return slice(value, 0, limit)
  }
  self.weight -= self.costs.remove(0)
  if self.chunks.length() == 1 || self.weight < 0.0 {
    self.weight = 0.0
  }
  self.chunks.remove(0)
}

///|
fn WebQueue::clear(self : WebQueue) -> Unit {
  self.chunks.clear()
  self.costs.clear()
  self.weight = 0.0
}

///|
extern "js" fn web_methods(
  desired : () -> Double,
  count : () -> Int32,
  put : (Value, Double) -> Unit,
  take : (Int32) -> Value,
  clear : () -> Unit,
  byte_count : (Int32, Int32, Int32, Int32) -> Int32,
  return_tail : (Value, Int32, Int32) -> Int32,
) -> Value =
  #| (desired, count, put, take, clear, byteCount, returnTail) =>
  #|   ({ desired, count, put, take, clear, byteCount, returnTail })

///|
fn web_queue(high : Double) -> Value {
  // Avoid constructing an ArrayView while user-defined prototype setters
  // can intercept its start field on the JavaScript target.
  let state : WebQueue = {
    chunks: @deque.Deque::from_iter(Iter::empty()),
    costs: @deque.Deque::from_iter(Iter::empty()),
    high,
    weight: 0.0,
  }
  web_methods(
    () => state.high - state.weight,
    () => state.chunks.length(),
    (chunk, size) => state.put(chunk, size),
    limit => state.take(limit),
    () => state.clear(),
    (capacity, filled, minimum, unit) => {
      state.byte_count(capacity, filled, minimum, unit)
    },
    (view, filled, unit) => state.return_tail(view, filled, unit),
  )
}

///|
extern "js" fn bind_web_queue(create : (Double) -> Value) -> Unit =
  #| create => { globalThis.__nodeMbt.streamCore.webQueue = create; }
