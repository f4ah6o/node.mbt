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
test "header role and response payload constraints" {
  assert_eq(field_error("request", ":authority", "local", false), "")
  assert_eq(
    field_error("trailers", ":status", "200", false),
    "ERR_HTTP2_INVALID_PSEUDOHEADER",
  )
  assert_eq(field_error("response", "te", "trailers", false), "")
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
