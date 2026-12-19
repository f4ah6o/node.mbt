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
) -> Value =
  #| (desired, count, put, take, clear) => ({ desired, count, put, take, clear })

///|
fn web_queue(high : Double) -> Value {
  let state : WebQueue = {
    chunks: @deque.Deque([]),
    costs: @deque.Deque([]),
    high,
    weight: 0.0,
  }
  web_methods(
    () => state.high - state.weight,
    () => state.chunks.length(),
    (chunk, size) => state.put(chunk, size),
    limit => state.take(limit),
    () => state.clear(),
  )
}

///|
extern "js" fn bind_web_queue(create : (Double) -> Value) -> Unit =
  #| create => { globalThis.__nodeMbt.streamCore.webQueue = create; }
