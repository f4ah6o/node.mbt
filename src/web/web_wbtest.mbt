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
test "inspect preserves spelling and insertion order independently of sorted iteration" {
  let list = HeaderList::new()
  assert_true(list.put("X-Name", "a", true))
  assert_true(list.put("x-name", "b", true))
  assert_true(list.put("Set-Cookie", "c=1", true))
  assert_true(list.put("set-cookie", "d=2", true))
  let lines : Array[String] = []
  list.original(false, (k, v) => lines.push(k + ": " + v))
  assert_eq(lines, ["X-Name: a, b", "Set-Cookie: c=1, d=2"])
  assert_true(list.put("x-NAME", "other", false))
  let copied : Array[String] = []
  list.original(true, (k, v) => copied.push(k + ": " + v))
  assert_eq(copied, ["x-NAME: other", "Set-Cookie: c=1", "Set-Cookie: d=2"])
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
        reader.feed(chunk.to_owned(), (kind, data, _) => {
          events.push((kind, data))
        }),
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
    assert_eq(SocketReader::new().feed(frame, (_, _, _) => ()), 1002)
  }
  assert_eq(
    SocketReader::new().feed(b"\x82\x7f\x00\x00\x00\x00\x08\x00\x00\x01", (
      _,
      _,
      _,
    ) => ()),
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

///|
test "dispatcher limits apply to a whole WebSocket message" {
  let wire = b"\x01\x02ab\x89\x01!\x80\x02cd"
  let ignore_frame = (_, _, _) => ()
  assert_eq(SocketReader::new(max_message=3).feed(wire, ignore_frame), 1009)
  assert_eq(SocketReader::new(max_fragments=1).feed(wire, ignore_frame), 1009)
  let reader = SocketReader::new(max_fragments=2, max_message=4)
  assert_eq(reader.feed(wire, ignore_frame), 0)
  assert_eq(reader.feed(wire, ignore_frame), 0)
}

///|
test "timeline overflow is delivered after the listener can make space" {
  let timeline = Timeline::new()
  timeline.resource_limit = 1.0
  assert_false(timeline.add("resource", "a", 3.0, 1))
  assert_true(timeline.add("resource", "b", 2.0, 2))
  assert_false(timeline.add("resource", "c", 4.0, 3))
  timeline.clear("resource", false, "")
  timeline.flush()
  assert_eq(timeline.resources, 1)
  assert_eq(timeline.entries[0].3, 2)
  assert_true(timeline.pending.is_empty())
  assert_eq(transfer_size("local", 2.0), 0.0)
  assert_eq(transfer_size("", 20.0), 320.0)
}

///|
test "timeline selects in start-time order and resolves the last mark by insertion" {
  let timeline = Timeline::new()
  assert_false(timeline.add("mark", "x", 4.0, 1))
  assert_false(timeline.add("measure", "x", 2.0, 2))
  assert_false(timeline.add("mark", "x", 2.0, 3))
  assert_false(timeline.add("mark", "y", 1.0, 4))
  let values : Array[Int32] = []
  timeline.select(false, "", true, "x", handle => values.push(handle))
  assert_eq(values, [2, 3, 1])
  assert_eq(timeline.last_mark("x"), 2.0)
  timeline.clear("mark", true, "x")
  assert_eq(timeline.last_mark("x"), -1.0)
  assert_eq(timeline.entries.length(), 2)
}

///|
test "permessage-deflate options and fragmentation" {
  let mut settings = (0, false)
  assert_true(
    deflate_options(
      "permessage-deflate; server_no_context_takeover; server_max_window_bits=12",
      (bits, reset) => settings = (bits, reset),
    ),
  )
  assert_eq(settings, (12, true))
  for
    value in [
      "permessage-deflate; server_max_window_bits=7", "permessage-deflate; server_max_window_bits",
      "permessage-deflate; server_no_context_takeover=1", "permessage-deflate; client_no_context_takeover; client_no_context_takeover",
      "permessage-deflate, other",
    ] {
    assert_false(deflate_options(value, (_, _) => ()))
  }
  let reader = SocketReader::new(compression=true)
  let events = []
  assert_eq(
    reader.feed(b"\x41\x02ab\x89\x01!\x80\x02cd\x82\x00", (op, data, packed) => {
      events.push((op, data, packed))
    }),
    0,
  )
  assert_eq(events, [(9, b"!", false), (1, b"abcd", true), (2, b"", false)])
  assert_eq(reader.feed(b"\xc9\x00", (_, _, _) => ()), 1002)
}

///|
test "response decoders require a completely supported encoding chain" {
  let chain = []
  assert_true(
    content_decoders("X-Gzip, br, deflate", value => chain.push(value)),
  )
  assert_eq(chain, ["deflate", "createBrotliDecompress", "createGunzip"])
  chain.clear()
  assert_true(content_decoders("custom, gzip", value => chain.push(value)))
  assert_true(chain.is_empty())
  assert_false(
    content_decoders("gzip,br,gzip,gzip,gzip,br", value => chain.push(value)),
  )
  assert_true(chain.is_empty())
}

///|
test "resolution and upper-equivalent bounds track high dynamic range" {
  let counts = Distribution::new(1L, 9007199254740991L, 3, 0.0, 0L)
  assert_eq(counts.slots, 45056)
  for value in [0L, 1L, 2048L, 2049L, 4096L] {
    counts.record(value, 0L)
  }
  assert_eq(counts.total, 5L)
  assert_eq(counts.read("min"), 0L)
  assert_eq(counts.read("max"), 4099L)
  assert_eq(counts.percentile(50.0), 2049L)
  assert_eq(counts.lookup(2049L, false), 2.0)
  assert_eq(counts.lookup(2049L, true), 0.8)
  assert_eq(counts.metric("mean"), 1639.4)
  let ranks : Array[Int64] = []
  counts.percentiles((_, v) => ranks.push(v))
  assert_eq(ranks, [0L, 2048L, 2048L, 4096L, 4096L])
}

///|
test "coordinated omission counts equivalent intervals without storing each one" {
  let counts = Distribution::new(1L, 1000000000L, 3, 0.5, 10L)
  counts.record(1000000000L, 1L)
  assert_eq(counts.total, 1000000000L)
  assert_eq(counts.read("min"), 1L)
  assert_eq(counts.lookup(12345L, false), 8.0)
  assert_eq(counts.average, 1000000000.0)
  counts.record(1000000001L, 0L)
  assert_eq(counts.read("exceeds"), 1L)
  assert_eq(counts.total, 1000000000L)
  assert_false(counts.restore(-1, 1L))
  assert_false(counts.restore(1, 9223372036854775807L))
}

///|
test "monitor default layout, max 64-bit and zero-valued observations" {
  let counts = Distribution::new(1000L, 9223372036854775807L, 3, 0.0, 0L)
  assert_eq(counts.slots, 46080)
  assert_eq(counts.read("min"), 9223372036854775807L)
  counts.record(0L, 0L)
  counts.record(1L, 0L)
  assert_eq(counts.lookup(0L, false), 2.0)
  counts.record(9223372036854775807L, 0L)
  assert_eq(counts.read("max"), 9223372036854775807L)
  assert_eq(counts.percentile(100.0), 9223372036854775807L)
}

///|
test "session storage replacements keep quota accounting atomic" {
  let store = SessionStore::new(capacity=4)
  assert_true(store.put("a", "💻"))
  assert_eq(store.used, 3)
  assert_true(store.put("b", ""))
  assert_false(store.put("a", "123"))
  assert_eq(store.values.get("a"), Some("💻"))
  assert_eq(store.used, 4)
  assert_true(store.put("a", ""))
  store.delete("b")
  store.delete("b")
  assert_eq(store.used, 1)
  assert_true(store.put("b", "12"))
}

///|
test "session keys follow UTF-16LE byte order including prefixes" {
  let store = SessionStore::new()
  for key in ["b", "aa", "☃", "2", "11", "a", ""] {
    assert_true(store.put(key, ""))
  }
  assert_eq(store.keys(), ["", "☃", "11", "2", "a", "aa", "b"])
  store.delete("2")
  assert_true(store.put("ab", "value"))
  assert_eq(store.keys(), ["", "☃", "11", "a", "aa", "ab", "b"])
}

///|
test "event stream commits blank line, CRLF across chunks and data without colon" {
  let stream = EventStream::new("", 3000)
  let log : Array[String] = []
  let emit = (kind, data, id, retry, present) => {
    log.push("\{kind}:\{data}:\{id}:\{retry}:\{present}")
    true
  }
  for
    chunk in [
      ": ignored\rid: 3\r", "\nretry: 01\nevent: tick\nda", "ta:  一\r", "data: 🌎\r\n\r",
      "\ndata\n\nid: bad\u0000id\nretry: 2s\n\n", "id\nretry: 2147483648\ndata:final\n\ndata: unfinished\n",
    ] {
    stream.feed(chunk, emit)
  }
  assert_eq(log, [
    "tick: 一\n🌎:3:1:true", "message::3:1:true", "message::3:1:false", "message:final::1:true",
  ])
}

///|
test "event stream close inside listener stops dispatch for remaining data" {
  let stream = EventStream::new("", 3000)
  let log : Array[String] = []
  stream.feed("data: one\n\ndata: two\n\n", (_, data, _, _, _) => {
    log.push(data)
    false
  })
  assert_eq(log, ["one"])
}
