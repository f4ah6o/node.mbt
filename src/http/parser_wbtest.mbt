///|
test "one byte reads, binary chunks, extensions, trailers, pipelining" {
  let p = Parser::new("", 16384, 2000, false)
  let wire = b"POST /a HTTP/1.1\r\nHost: local\r\nTransfer-Encoding: chunked\r\n\r\n" +
    b"3;a=1\r\na\x00\xff\r\n2\r\n\r\n\r\n0\r\nX-Last: done\r\n\r\n" +
    b"GET /b HTTP/1.1\r\nHost: local\r\n\r\n"
  let events = []
  let mut body = b""
  for byte in wire {
    let chunk : Bytes = [byte]
    let mut pos = 0
    while true {
      pos = p.advance(chunk, pos, false)
      match p.event {
        "" => break
        "body" => body = body + chunk[p.body_start:pos].to_owned()
        "complete" if events.length() == 1 => {
          assert_true(p.payload.contains("done"))
          events.push(p.event)
        }
        _ => events.push(p.event)
      }
    }
    assert_eq(pos, 1)
  }
  assert_eq(events, ["headers", "complete", "headers", "complete"])
  assert_eq(body, b"a\x00\xff\r\n")
  assert_true(p.idle())
}

///|
test "logical header count does not change request body length" {
  let p = Parser::new("", 16384, 1, false)
  let wire = b"POST / HTTP/1.1\r\nHost: local\r\nContent-Length: 4\r\n\r\nbodyGET /"
  let head = p.advance(wire, 0, false)
  assert_eq(p.event, "headers")
  assert_false(p.payload.contains("Content-Length"))
  let end = p.advance(wire, head, false)
  assert_eq(p.event, "body")
  assert_eq(wire[p.body_start:end].to_owned(), b"body")
  assert_eq(p.advance(wire, end, false), end)
  assert_eq(p.event, "complete")
  assert_true(p.idle())
}

///|
test "responses with no payload, informational responses and EOF-delimited bodies" {
  let h = Parser::new("HEAD", 1024, 0, false)
  let header = b"HTTP/1.1 200 OK\r\nContent-Length: 91\r\n\r\n"
  assert_eq(h.advance(header, 0, false), header.length())
  assert_eq(h.event, "headers")
  assert_eq(h.advance(b"", 0, false), 0)
  assert_eq(h.event, "complete")
  let p = Parser::new("GET", 1024, 0, false)
  let wire = b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.0 200 OK\r\n\r\na"
  let mut offset = 0
  for expected in ["headers", "complete", "headers", "body"] {
    offset = p.advance(wire, offset, false)
    assert_eq(p.event, expected)
  }
  assert_eq(offset, wire.length())
  assert_eq(p.advance(wire, offset, true), offset)
  assert_eq(p.event, "complete")
}

///|
test "framing accepts unsigned lengths only and bounds incomplete input" {
  assert_eq(size_number("00000013", 10UL), Some(13UL))
  assert_eq(size_number("ffffffffffffffff", 16UL), Some(0xffffffffffffffffUL))
  assert_eq(size_number("10000000000000000", 16UL), None)
  assert_eq(size_number("18446744073709551616", 10UL), None)
  assert_eq(size_number("-1", 10UL), None)
  let p = Parser::new("", 80, 0, false)
  ignore(p.advance(b"GET / HTTP/1.1\r\nHost: local", 0, true))
  assert_eq(p.event, "error")
  assert_eq(p.payload, "HPE_INVALID_EOF_STATE")
  let q = Parser::new("", 16, 0, false)
  ignore(q.advance(b"GET / HTTP/1.1\r\nHost: local", 0, false))
  assert_eq(q.payload, "HPE_HEADER_OVERFLOW")
}

///|
test "duplicate fields preserve order and special cases" {
  let fields = Fields::new()
  fields.add("Cookie", "a=1")
  fields.add("cookie", "b=2")
  fields.add("Set-Cookie", "c=1")
  fields.add("Set-Cookie", "d=1")
  fields.add("Content-Type", "a")
  fields.add("Content-Type", "b")
  assert_true(
    fields.view(false)
    is {
      "headers": {
        "cookie": "a=1; b=2",
        "set-cookie": ["c=1", "d=1"],
        "content-type": "a",
        ..
      },
      ..
    },
  )
  assert_true(
    fields.view(true) is { "headers": { "content-type": "a, b", .. }, .. },
  )
}

///|
test "upgrade leaves following bytes to the next protocol" {
  let p = Parser::new("", 1024, 0, false)
  let wire = b"GET /chat HTTP/1.1\r\nHost: local\r\nConnection: keep-alive, Upgrade\r\nUpgrade: demo\r\n\r\ndata"
  let n = p.advance(wire, 0, false)
  assert_eq(wire[n:].to_owned(), b"data")
  assert_eq(p.event, "headers")
  assert_true(p.payload.contains("\"upgrade\":true"))
}

///|
test "response framing distinguishes immediate end and streamed writes" {
  let plan = fn(verb, status, known, length, trailer) {
    outgoing(false, verb, status, known, length, "", trailer, true, true, true)
  }
  assert_eq(plan("HEAD", 200, true, false, false), "none")
  assert_eq(plan("GET", 204, true, false, false), "none")
  assert_eq(plan("GET", 200, true, false, false), "addLength")
  assert_eq(plan("GET", 200, false, false, false), "addChunked")
  assert_eq(plan("GET", 200, true, false, true), "addChunked")
  assert_eq(plan("GET", 200, false, true, false), "fixed")
}

///|
test "method defaults, expectations and connection limit" {
  assert_eq(dispatch_request("1.1", true, false, false, "", 1, 0), "badRequest")
  assert_eq(dispatch_request("1.0", true, false, false, "", 1, 0), "request")
  assert_eq(
    dispatch_request("1.1", true, true, true, "100-ConTinue", 1, 0),
    "checkContinue",
  )
  assert_eq(
    dispatch_request("1.1", true, true, true, "unexpected", 1, 0),
    "checkExpectation",
  )
  assert_eq(
    dispatch_request("1.1", true, true, true, "", 1, 0),
    "checkExpectation",
  )
  assert_eq(dispatch_request("1.1", true, true, false, "", 1, 0), "request")
  assert_eq(dispatch_request("1.1", true, true, false, "", 3, 2), "dropRequest")
  assert_eq(dispatch_request("1.0", false, true, false, "", 3, 2), "request")
  assert_eq(
    dispatch_request("1.1", true, true, true, "100-Continue, custom", 1, 2),
    "checkContinue",
  )
  assert_eq(
    connection_header(true, 5300, 4, true),
    "Connection: keep-alive\r\nKeep-Alive: timeout=5, max=4\r\n",
  )
  assert_false(body_by_default("GET"))
  assert_true(body_by_default("POST"))
}

///|
test "WebSocket framing preserves bytes outside the destination" {
  let output : FixedArray[Byte] = [0xee, 0, 0, 0, 0, 0, 0xee]
  websocket_mask(b"Hello", b"\x37\xfa\x21\x3d", output, 1, 5, true)
  assert_eq(Bytes::from_array(output), b"\xee\x7f\x9f\x4d\x51\x58\xee")
}

///|
test "idle parsers discard in-flight messages and accept a new direction" {
  let pool : ParserPool = { idle: [], capacity: 2.0, }
  let req = pool.acquire("", 2048, 64, false)
  let partial = b"POST /incoming HTTP/1.1\r\nHost: local\r\nX-Old: partial\r"
  assert_eq(req.advance(partial, 0, false), partial.length())
  assert_false(req.idle())
  let other = pool.acquire("", 16, 2, false)
  pool.release(req)
  pool.release(other)
  pool.resize(1.0)
  assert_eq(pool.idle.length(), 1)
  let res = pool.acquire("HEAD", 8192, 128, true)
  assert_true(res.idle())
  let input = b"HTTP/1.1 200 OK\r\nContent-Length: 32\r\n\r\n"
  let pos = res.advance(input, 0, false)
  assert_eq(res.event, "headers")
  assert_false(res.payload.contains("Old"))
  assert_eq(res.advance(input, pos, false), pos)
  assert_eq(res.event, "complete")
  pool.release(res)
  assert_eq(pool.idle.length(), 1)
}

///|
test "queued agent handoff and idle timeout hints" {
  assert_eq(
    release_action(true, true, false, 1.0, 0.0, 1.0, 1.0, 1.0, 1.0),
    "handoff",
  )
  assert_eq(
    release_action(true, false, false, 1.0, 0.0, 1.0, 1.0, 1.0, 1.0),
    "close",
  )
  assert_eq(
    release_action(true, false, true, 1.0, 0.0, 1.0, 1.0, 1.0, 1.0),
    "idle",
  )
  assert_eq(idle_timeout(5000, "timeout=2, max=20", 1000), 1000)
  assert_eq(idle_timeout(5000, "timeout=1", 1000), -1)
  assert_eq(idle_timeout(5000, "timeout=200", 1000), 5000)
  assert_eq(idle_timeout(5000, "timeout=unknown", 1000), 5000)
}

///|
test "raw field lookup only folds ASCII towards a lowercase name" {
  assert_true(ascii_match("X-SAMPLE", "x-sample"))
  assert_true(ascii_match("Mixed", "Mixed"))
  assert_false(ascii_match("mixed", "Mixed"))
  assert_false(ascii_match("X-A", "x-ab"))
  assert_false(ascii_match("Ü", "ü"))
}

///|
test "request deadlines span the header and body of one message" {
  assert_false(request_expired(39, false, 40, 70))
  assert_true(request_expired(40, false, 40, 70))
  assert_false(request_expired(41, true, 40, 70))
  assert_true(request_expired(70, true, 40, 70))
  assert_true(request_expired(70, false, 0, 70))
  assert_false(request_expired(99, true, 40, 0))
  assert_false(request_expired(99, false, 0, 0))
  assert_true(valid_target("/foo%20bar"))
  assert_false(valid_target("/foo bar"))
  assert_false(valid_target("/テスト"))
}

///|
test "one link per Early Hints entry" {
  assert_true(valid_link("</site.css>; rel=preload; as=style"))
  assert_true(valid_link("<https://localhost>; rel=preconnect; crossorigin"))
  assert_false(valid_link("site.css"))
  assert_false(valid_link("</a>, </b>"))
  assert_false(valid_link("</site>; rel=preload now"))
  assert_false(valid_link("</site>;"))
  assert_false(valid_link("</site>\r\n"))
}

///|
test "request authority used for connection pooling" {
  assert_eq(authority_host("localhost", ""), "localhost")
  assert_eq(authority_host("127.0.0.1", "localhost:443"), "localhost")
  assert_eq(authority_host("localhost", "[::1]:443"), "::1")
  assert_eq(authority_host("localhost", "[::1]"), "::1")
}

///|
test "client authority preserves bracketed addresses and CONNECT targets" {
  assert_eq(client_authority("::1", "8000"), "[::1]:8000")
  assert_eq(client_authority("[::1]", ""), "[::1]")
  assert_eq(client_authority("localhost", "80"), "localhost:80")
  assert_eq(client_host("localhost", "GET", "/a", true), "localhost")
  assert_eq(client_host("localhost", "CONNECT", "local:55", true), "local:55")
  assert_eq(client_host("localhost", "GET", "/a", false), "")
}

///|
test "request close selects the owner of each failure" {
  assert_eq(client_close(false, true, false, false), "close")
  assert_eq(client_close(false, false, false, false), "hangup")
  assert_eq(client_close(true, true, false, false), "hangup")
  assert_eq(client_close(true, false, true, false), "close")
  assert_eq(client_close(true, false, true, true), "report")
}

///|
test "standalone parser limits are scoped to each field block" {
  let p = Parser::new("", 16384, 0, false)
  p.set_pair_limit(-1)
  let wire = b"POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n" +
    b"0\r\nA: 1\r\nB: 2\r\n\r\nGET / HTTP/1.1\r\nC: 3\r\nD: 4\r\n\r\n"
  let mut pos = p.advance(wire, 0, false)
  assert_eq(p.event, "pairLimit")
  p.set_pair_limit(2)
  pos = p.advance(wire, pos, false)
  assert_eq(p.event, "headers")
  pos = p.advance(wire, pos, false)
  assert_eq(p.event, "pairLimit")
  p.set_pair_limit(4)
  pos = p.advance(wire, pos, false)
  assert_eq(p.event, "complete")
  pos = p.advance(wire, pos, false)
  assert_eq(p.event, "pairLimit")
  p.set_pair_limit(2)
  pos = p.advance(wire, pos, false)
  assert_eq(p.event, "error")
  assert_eq(p.payload, "HPE_HEADER_OVERFLOW")
  assert_eq(wire[pos:].to_owned(), b" 4\r\n\r\n")
}

///|
test "coalesced chunk framing follows hexadecimal digit boundaries" {
  assert_eq(pending_chunk_size(0, 75), 0.0)
  assert_eq(pending_chunk_size(15, 75), 95.0)
  assert_eq(pending_chunk_size(16, 75), 97.0)
  assert_eq(pending_chunk_size(256, 0), 263.0)
  assert_eq(pending_chunk_size(4294967296.0, 0), 4294967309.0)
  assert_eq(chunk_prefix(0), "0\r\n")
  assert_eq(chunk_prefix(255), "ff\r\n")
  assert_eq(chunk_prefix(4294967296.0), "100000000\r\n")
}

///|
test "agent keep-alive hints use the leading decimal run and an untruncated margin" {
  assert_eq(idle_timeout(5000, "timeout=3; max=1", 1000), 2000)
  assert_eq(idle_timeout(5000, "timeout=02 extra", 0.5), 1999.5)
  assert_eq(idle_timeout(5000, "Timeout=2", 0), 5000)
  assert_eq(idle_timeout(5000, "timeout=+2", 0), 5000)
  assert_eq(idle_timeout(5000, "timeout=2147485", 2147484000), 1000)
  assert_eq(idle_timeout(5000, "timeout=2", 2147484000), -1)
}
