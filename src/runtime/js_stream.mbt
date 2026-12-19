///|
/// A Duplex can receive shutdown before the underlying write callback runs.
/// Keep the ordering rule independent of JS request objects and native IDs.
priv struct StreamBridge {
  mut writes : Int
  mut shutdown : Bool
  mut closed : Bool
}

///|
fn StreamBridge::new() -> StreamBridge {
  { writes: 0, shutdown: false, closed: false }
}

///|
fn StreamBridge::write(self : StreamBridge) -> Bool {
  if self.closed || self.shutdown {
    return false
  }
  self.writes += 1
  true
}

///|
fn StreamBridge::complete(self : StreamBridge) -> Bool {
  if self.closed || self.writes == 0 {
    return false
  }
  self.writes -= 1
  self.shutdown && self.writes == 0
}

///|
/// Negative means cancel the request. Zero defers it until the last write.
fn StreamBridge::stop(self : StreamBridge) -> Int {
  if self.closed || self.shutdown {
    return -1
  }
  self.shutdown = true
  if self.writes == 0 {
    1
  } else {
    0
  }
}

///|
fn StreamBridge::close(self : StreamBridge) -> Bool {
  if self.closed {
    return false
  }
  self.closed = true
  true
}

///|
extern "js" fn export_bridge(
  create : () -> StreamBridge,
  write : (StreamBridge) -> Bool,
  complete : (StreamBridge) -> Bool,
  stop : (StreamBridge) -> Int,
  close : (StreamBridge) -> Bool,
) -> Unit =
  #| (create, write, complete, stop, close) => {
  #|   globalThis.__nodeMbt.streamBridge = {create, write, complete, stop, close};
  #| }

///|
fn install_stream_bridge() -> Unit {
  export_bridge(
    StreamBridge::new,
    StreamBridge::write,
    StreamBridge::complete,
    StreamBridge::stop,
    StreamBridge::close,
  )
}

///|
test "a graceful shutdown waits for outstanding writes, cancellation never resumes" {
  let bridge = StreamBridge::new()
  assert_true(bridge.write())
  assert_true(bridge.write())
  assert_eq(bridge.stop(), 0)
  assert_false(bridge.write())
  assert_false(bridge.complete())
  assert_true(bridge.complete())
  assert_false(bridge.complete())
  assert_eq(bridge.stop(), -1)
  assert_true(bridge.close())
  assert_false(bridge.close())
  let cancelled = StreamBridge::new()
  assert_true(cancelled.write())
  assert_true(cancelled.close())
  assert_false(cancelled.complete())
  assert_eq(cancelled.stop(), -1)
  assert_eq(StreamBridge::new().stop(), 1)
}
