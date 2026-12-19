///|
test "field ordering is lexical, duplicate cookies survive" {
  let fields = HeaderList::new()
  assert_true(fields.put("z", "last", true))
  assert_true(fields.put("set-cookie", "one=a; Path=/", true))
  assert_true(fields.put("set-cookie", "two=b; Path=/", true))
  assert_true(fields.put("cookie", " x=1", true))
  assert_true(fields.put("cookie", "y=2\t", true))
  assert_true(fields.put("alpha", "first", true))
  assert_false(fields.put("alpha", "a\rb", false))
  let entries : Array[String] = []
  fields.each((name, value) => entries.push(name + "=" + value))
  assert_eq(entries, [
    "alpha=first", "cookie=x=1; y=2", "set-cookie=one=a; Path=/", "set-cookie=two=b; Path=/",
    "z=last",
  ])
}

///|
test "HTTP method and request restrictions" {
  assert_eq(request_method("post"), "POST")
  assert_eq(request_method("custom"), "custom")
  for bad in ["", "trAce", "connect", "a b", "a:b", "a\\b", "a/b", "a\n", "あ"] {
    assert_eq(request_method(bad), "")
  }
  assert_true(
    request_error("POST", "cors", "default", true, true, true, false).is_empty(),
  )
  assert_false(
    request_error("GET", "cors", "default", true, false, false, false).is_empty(),
  )
  assert_false(
    request_error("PUT", "no-cors", "default", true, false, false, false).is_empty(),
  )
  assert_false(
    request_error("POST", "cors", "default", true, true, false, false).is_empty(),
  )
  assert_false(allow_body(204, "GET"))
  assert_false(allow_body(200, "HEAD"))
  assert_true(allow_body(201, "POST"))
}

///|
test "request headers distinguish a streaming payload from an empty body" {
  let streaming = HeaderList::new()
  assert_true(streaming.put("host", "old.example", true))
  assert_eq(streaming.prepare("POST", "cors", "no-store", "", true, 2), "")
  assert_eq(streaming.get("transfer-encoding"), "chunked")
  assert_eq(streaming.get("cache-control"), "no-cache")
  assert_eq(streaming.get("host"), "")
  assert_eq(streaming.get("accept-encoding"), "br, gzip, deflate, zstd")
  let empty = HeaderList::new()
  assert_eq(empty.prepare("PUT", "cors", "default", "", false, 0), "")
  assert_eq(empty.get("content-length"), "0")
  assert_false(
    empty.prepare("PUT", "cors", "default", "6", false, 0).is_empty(),
  )
  assert_false(allowed_port(25))
  assert_true(allowed_port(443))
}

///|
test "redirects drop credentials across origins and discard changed bodies" {
  assert_eq(redirect_method(301, "POST"), "GET")
  assert_eq(redirect_method(302, "PUT"), "PUT")
  assert_eq(redirect_method(303, "HEAD"), "HEAD")
  assert_eq(redirect_method(303, "PUT"), "GET")
  assert_eq(redirect_method(307, "POST"), "POST")
  assert_true(redirect_drop("authorization", true, false))
  assert_false(redirect_drop("authorization", false, false))
  assert_true(redirect_drop("content-type", false, true))
  assert_false(redirect_drop("content-type", true, false))
}

///|
test "multipart parsing keeps binary bytes and honors quoted parameters" {
  let body = b"--x\r\ncontent-disposition: form-data; name=\"file\"; filename=\"a;b.bin\"\r\n\r\n" +
    b"\x00\xff\r\n--xMore\r\n--x--\r\n"
  let mut payload = b""
  let mut info = ""
  assert_true(
    parse_parts(body, "multipart/form-data; boundary=\"x\"", (
      name,
      file,
      filename,
      _,
      start,
      end,
    ) => {
      payload = body[start:end].to_owned()
      info = "\{name} \{file} \{filename}"
    }),
  )
  assert_eq(info, "file true a;b.bin")
  assert_eq(payload, b"\x00\xff\r\n--xMore")
  assert_false(
    parse_parts(body, "multipart/form-data; boundary=wrong", (_, _, _, _, _, _) => {
      ()
    }),
  )
}

///|
test "MIME normalization and multipart field decoding" {
  assert_eq(mime("invalid", false), "")
  assert_eq(mime("invalid", true), "text/plain;charset=US-ASCII")
  assert_eq(mime("; charset=UTF-8", true), "text/plain;charset=UTF-8")
  assert_eq(
    mime("TEXT/PLAIN; A=1; b=\"a;b\"; a=2", false),
    "text/plain;a=1;b=\"a;b\"",
  )
  let fields = parameters("form-data; name=\" a%22b%0d%0A \"", disposition=true)
  assert_eq(fields.get("name"), Some(" a\"b\r\n "))
}

///|
test "integrity metadata only selects digests at the strongest available level" {
  let observed = []
  let first = "A".repeat(43)
  let second = "B".repeat(64)
  let metadata = "sha256-\{first}=\tsha384-\{second} sha256-\{first}"
  assert_eq(integrity(metadata, digest => observed.push(digest)), "sha384")
  assert_eq(observed, [second])
}

///|
test "socket parser reassembles fragments and interleaved control frames" {
  let wire = b"\x01\x02ab\x89\x01!\x80\x02cd\x82\x00\x88\x02\x03\xe8"
  for split = 0; split <= wire.length(); split = split + 1 {
    let reader = SocketReader::new()
    let events : Array[(Int32, Bytes)] = []
    for chunk in [wire[:split], wire[split:]] {
      assert_eq(
        reader.feed(chunk.to_owned(), (kind, data) => events.push((kind, data))),
        0,
      )
    }
    assert_eq(events, [(9, b"!"), (1, b"abcd"), (2, b""), (8, b"\x03\xe8")])
  }
}

///|
test "socket parser checks direction, frame types and message bounds" {
  for
    frame in [
      b"\x80\x00", b"\x81\x80", b"\xc1\x00", b"\x09\x00", b"\x88\x01", b"\x82\x7e\x00\x01",
    ] {
    assert_eq(SocketReader::new().feed(frame, (_, _) => ()), 1002)
  }
  assert_eq(
    SocketReader::new().feed(b"\x82\x7f\x00\x00\x00\x00\x08\x00\x00\x01", (_, _) => {
      ()
    }),
    1009,
  )
  assert_eq(frame_prefix(1, 125), b"\x81\xfd")
  assert_eq(frame_prefix(2, 126), b"\x82\xfe\x00\x7e")
  assert_eq(frame_prefix(2, 65536), b"\x82\xff\x00\x00\x00\x00\x00\x01\x00\x00")
  assert_true(close_code(1000, false))
  assert_true(close_code(1001, true))
  assert_false(close_code(1001, false))
  assert_false(close_code(1006, true))
}
