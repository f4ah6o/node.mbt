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
  assert_eq(mime("TEXT/PLAIN; A=1; b=\"a;b\"; a=2", false), "text/plain;a=1;b=\"a;b\"")
  let fields = parameters("form-data; name=\" a%22b%0d%0A \"", disposition=true)
  assert_eq(fields.get("name"), Some(" a\"b\r\n "))
}
