///|
test "graceful HTTP/2 shutdown waits only for the secure client" {
  assert_eq(shutdown_action(true, true, true, false, false), "flush")
  assert_eq(shutdown_action(false, true, true, false, false), "awaitPeer")
  assert_eq(shutdown_action(false, true, true, false, true), "end")
  assert_eq(shutdown_action(false, true, true, true, false), "end")
  assert_eq(shutdown_action(false, true, false, false, false), "end")
  assert_eq(shutdown_action(false, false, true, false, false), "end")
}

///|
test "settings preserve 32 bits in network order" {
  let bytes = FixedArray::make(12, b'\x00')
  pack(bytes, 0, 3, 4294967295.0)
  pack(bytes, 6, 5, 32768.0)
  let wire = Bytes::from_array(bytes)
  assert_eq(wire, b"\x00\x03\xff\xff\xff\xff\x00\x05\x00\x00\x80\x00")
  let entries = []
  unpack(wire, (k, v) => entries.push((k, v)))
  assert_eq(entries, [(3, 4294967295.0), (5, 32768.0)])
  assert_false(valid_setting(4, 2147483648.0))
  assert_false(valid_setting(5, 10000.0))
  assert_true(valid_setting(5, 16384.0))
}

///|
test "the encoded batch and writable queue have separate lifetimes" {
  let first = Flow::new()
  let other = Flow::new()
  first.track_write(3.0)
  assert_eq(first.buffer_size(1.0), 4.0)
  assert_eq(first.buffer_size(7.0), 10.0)
  assert_eq(other.buffer_size(7.0), 7.0)
  first.track_write(7.0)
  assert_eq(first.buffer_size(6.0), 13.0)
  first.track_write(0.0)
  assert_eq(first.buffer_size(0.0), 0.0)
}

///|
test "header admission counts retained fields separately from DATA pressure" {
  let budget = InboundBudget::new(1.0)
  let first = budget.open_stream()
  let second = budget.open_stream()
  first.retain_headers(10000.0)
  second.retain_headers(1000.0)
  first.retain_headers(5000.0)
  assert_eq(budget.available(), 984000.0)
  assert_false(first.update(990000.0, 990000.0))
  assert_eq(budget.available(), 0.0)
  assert_false(first.release())
  assert_eq(budget.available(), 999000.0)
  assert_false(second.release())
  assert_eq(budget.available(), 1000000.0)
}

///|
test "application queues share a session budget and only release complete chunks" {
  let budget = InboundBudget::new(1.0)
  let first = budget.open_stream()
  let second = budget.open_stream()
  assert_false(first.update(640000.0, 640000.0))
  assert_true(second.update(360000.0, 360000.0))
  assert_eq(budget.held, 1000256.0)
  assert_true(first.update(0.0, 639744.0))
  assert_false(first.update(0.0, 639743.0))
  assert_eq(budget.held, 999999.0)
  assert_true(second.update(100.0, 360100.0))
  assert_false(second.update(0.0, 45.0))
  assert_eq(budget.held, 640044.0)
  assert_false(second.update(0.0, 0.0))
  assert_false(first.update(0.0, 0.0))
  assert_eq(budget.held, 0.0)
}

///|
test "read credit accumulates until the consumer is ready" {
  let flow = Flow::new()
  assert_true(flow.step("respond"))
  assert_false(flow.step("respond"))
  assert_eq(flow.consume(100, false), 0)
  assert_eq(flow.consume(50, false), 0)
  assert_true(flow.step("finish"))
  assert_eq(flow.consume(0, true), 150)
  assert_true(flow.step("end"))
  assert_false(flow.step("end"))
  assert_eq(flow.consume(0, true), 0)
  assert_true(flow.step("close"))
  assert_false(flow.step("close"))
}

///|
test "server stream diagnostic flags include HEAD and trailer state" {
  let flow = Flow::new()
  assert_eq(flow.diagnostic_flags(false, false), 1)
  assert_true(flow.step("respond"))
  assert_eq(flow.diagnostic_flags(false, false), 5)
  assert_eq(flow.diagnostic_flags(true, false), 13)
  assert_eq(flow.diagnostic_flags(false, true), 37)
}

///|
test "origin updates retain insertion order and reject excess entries atomically" {
  let pool = Origins::new("https://local.test", 3.0)
  assert_true(pool.merge(["https://a.test", "https://a.test"]))
  assert_false(pool.merge(["https://b.test", "https://c.test"]))
  assert_eq(pool.snapshot(), ["https://local.test", "https://a.test"])
  pool.forget("https://a.test")
  assert_true(pool.merge(["https://c.test", "https://b.test"]))
  assert_eq(pool.snapshot(), [
    "https://local.test", "https://c.test", "https://b.test",
  ])
}

///|
test "header role and response payload constraints" {
  assert_eq(field_error("request", ":authority", "local", false), "")
  // A recognized request pseudo-header is encoded before the peer checks
  // the frame. A response-only value then fails on the stream.
  assert_eq(field_error("request", ":status", "200", false), "")
  assert_eq(
    field_error("request", ":unknown", "value", false),
    "ERR_HTTP2_INVALID_PSEUDOHEADER",
  )
  assert_eq(
    field_error("trailers", ":status", "200", false),
    "ERR_HTTP2_INVALID_PSEUDOHEADER",
  )
  assert_eq(field_error("response", "te", "trailers", false), "")
  assert_eq(
    field_error("response", "etag", "next", true),
    "ERR_HTTP2_HEADER_SINGLE_VALUE",
  )
  assert_eq(field_error("response", "cache-control", "public", true), "")
  assert_eq(field_mode("cookie"), "; ")
  assert_eq(field_mode("set-cookie"), "array")
  assert_eq(field_mode("vary"), ", ")
  assert_false(payload_allowed("HEAD", 200))
  assert_false(payload_allowed("GET", 304))
  assert_true(payload_allowed("POST", 201))
}

///|
test "file ranges stay within the opened regular file" {
  assert_eq(file_length(500.0, 8.0, -1.0), 492.0)
  assert_eq(file_length(500.0, 8.0, 3.0), 3.0)
  assert_eq(file_length(500.0, 420.0, 100.0), 80.0)
  assert_eq(file_length(500.0, 501.0, 20.0), 0.0)
}

///|
test "classic and extended CONNECT requests have different targets" {
  assert_eq(request_kind("GET", false, false, false, false), "request")
  assert_eq(request_kind("CONNECT", false, true, false, false), "tunnel")
  assert_eq(request_kind("CONNECT", true, true, true, true), "request")
  assert_eq(
    request_kind("CONNECT", false, false, false, false),
    "ERR_HTTP2_CONNECT_AUTHORITY",
  )
  assert_eq(
    request_kind("CONNECT", false, true, true, false),
    "ERR_HTTP2_CONNECT_SCHEME",
  )
  assert_eq(
    request_kind("CONNECT", false, true, false, true),
    "ERR_HTTP2_CONNECT_PATH",
  )
}

///|
test "session settings replace initial peer limits and keep updates" {
  let own = SessionSettings::new(false, 0.0)
  let peer = SessionSettings::new(true, 22.0)
  assert_eq(own.entries.get(3), Some(4294967295.0))
  assert_eq(peer.entries.get(3), Some(22.0))
  peer.begin_frame()
  assert_eq(peer.entries.get(3), Some(4294967295.0))
  peer.store(3, 11.0)
  peer.store(42, 314.0)
  let snapshot : Map[Int32, Double] = Map([])
  peer.snapshot((k, v) => snapshot[k] = v)
  peer.begin_frame()
  peer.store(42, 8.0)
  assert_eq(snapshot.get(42), Some(314.0))
  assert_eq(peer.entries.get(3), Some(11.0))
  assert_eq(peer.entries.get(42), Some(8.0))
}

///|
test "overlapping streams account bytes independently and retain first timestamps" {
  let metrics = SessionMetrics::new()
  let one = metrics.begin(10)
  let two = metrics.begin(12)
  one.record("read", 1000, 13)
  one.record("read", 4, 15)
  two.record("sent", 92, 16)
  two.record("headers", 0, 17)
  two.record("headers", 0, 18)
  assert_eq(two.finish(20), [0, 92, 0, 4, 5])
  assert_eq(one.finish(22), [1004, 0, 3, 0, 0])
  assert_eq(metrics.summary(), [2, 10, 2])
}
