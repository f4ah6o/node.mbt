///|
/// HTTP/2 receive-window updates and application buffering have different
/// lifetimes. A DATA frame can already have been delivered to a Readable
/// while the application has only taken a prefix of it.
priv struct InboundBudget {
  limit : Double
  mut held : Double
}

///|
fn InboundBudget::new(megabytes : Double) -> InboundBudget {
  let mb = if megabytes >= 1.0 { megabytes } else { 1.0 }
  { limit: mb * 1000000.0, held: 0.0, }
}

///|
priv struct InboundQueue {
  session : InboundBudget
  sizes : @queue.Queue[Double]
  mut queued : Double
  mut consumed_prefix : Double
}

///|
fn InboundBudget::open_stream(self : InboundBudget) -> InboundQueue {
  { session: self, sizes: @queue.Queue([]), queued: 0.0, consumed_prefix: 0.0, }
}

///|
/// Match the 128-byte accounting charge per queued chunk in Node 26.
/// Keep the charge for a partially read chunk until its last byte leaves
/// the stream and any associated compatibility request.
fn InboundQueue::update(
  self : InboundQueue,
  received : Double,
  remaining : Double,
) -> Bool {
  let session = self.session
  if received > 0.0 {
    self.sizes.push(received)
    self.queued += received
    session.held += received + 128.0
  }
  if remaining >= 0.0 && remaining < self.queued {
    let consumed = self.queued - remaining
    self.queued = remaining
    session.held -= consumed
    self.consumed_prefix += consumed
    while self.sizes.peek() is Some(size) {
      if size > self.consumed_prefix {
        break
      }
      ignore(self.sizes.pop())
      self.consumed_prefix -= size
      session.held -= 128.0
    }
  }
  session.held >= session.limit
}

///|
extern "js" fn register_inbound(
  budget : (Double) -> InboundBudget,
  queue : (InboundBudget) -> InboundQueue,
  update : (InboundQueue, Double, Double) -> Bool,
) -> Unit =
  #| (budget, inbound, buffered) => {
  #|   Object.assign(globalThis.__nodeMbt.http2Codec, { budget, inbound, buffered });
  #| }
