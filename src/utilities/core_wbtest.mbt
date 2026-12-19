///|
test "format consumes arguments in order and preserves unmatched specifiers" {
  let args = ["one", "two", "extra"]
  let render = (i, spec) => spec + args[i]
  assert_eq(format_args("%d %% %s %q", 3, render), "done % stwo %q extra")
  assert_eq(format_args("%% %s %%", 0, render), "%% %s %%")
  assert_eq(inspect_string("a'b\n"), "\"a'b\\n\"")
}

///|
test "ANSI closing codes are local to an attribute" {
  assert_eq(hex_color("#0fc"), "38;2;0;255;204")
  assert_eq(hex_color("#zzzzzz"), "")
  let inner = style_text("inner", ["32"], ["39"])
  assert_eq(
    style_text(inner + "!", ["31"], ["39"]),
    "\u001b[31m\u001b[32minner\u001b[31m!\u001b[39m",
  )
}

///|
test "clustered flags preserve raw token indices" {
  let tokens = []
  scan_args(
    ["-vofoo", "--no-verbose", "--", "-v"],
    c => if c == "v" { "verbose" } else { "out" },
    key => {
      match key {
        "verbose" => "boolean"
        "out" => "string"
        _ => ""
      }
    },
    true,
    (kind, i, name, _, value, source, negated) => {
      tokens.push((kind, i, name, value, source, negated))
    },
  )
  assert_eq(tokens, [
    ("option", 0, "verbose", "", 0, false),
    ("option", 0, "out", "foo", 2, false),
    ("option", 1, "verbose", "", 0, true),
    ("option-terminator", 2, "", "", 0, false),
    ("positional", 3, "", "-v", 1, false),
  ])
}

///|
test "URL resolution normalizes relative paths and preserves empty delimiters" {
  let parsed = parse_url_fields(
    "../%2e/日本?#", "https://host:443/a/b/c?old#old", true,
  )
  assert_eq(parsed[3], "host")
  assert_eq(parsed[4], "")
  assert_eq(parsed[5], "/a/%E6%97%A5%E6%9C%AC")
  assert_eq(parsed[6], "?")
  assert_eq(parsed[7], "#")
  assert_eq(parse_url_fields("https://host:65536", "", false).length(), 0)
}

///|
test "host canonicalization handles compact IPs and Unicode domains" {
  assert_eq(canonical_host("0x7f.1", true), Some("127.0.0.1"))
  assert_eq(canonical_host("[0:0::1]", true), Some("[::1]"))
  assert_eq(canonical_host("a.4294967296", true), None)
  assert_eq(url_domain("bücher.test", false), "xn--bcher-kva.test")
  assert_eq(url_domain("xn--bcher-kva.test", true), "bücher.test")
}

///|
test "component and form percent codecs use distinct rules" {
  assert_eq(percent_encode("a+b ~", "component"), "a%2Bb%20~")
  assert_eq(percent_encode("a+b ~", "form"), "a%2Bb+%7E")
  assert_eq(unescape_bytes("a+b%2B%", true, true), b"a b+%")
}

///|
test "dotenv quote scope and MIME quoted-pair parsing" {
  let entries = []
  parse_env("export X=\"a#b\nc\"\nY=a # b", (k, v) => entries.push((k, v)))
  assert_eq(entries, [("X", "a#b\nc"), ("Y", "a")])
  let params = []
  parse_mime_params(" Q=\"a;\\\"b\"; junk; A=b ", (k, v) => params.push((k, v)))
  assert_eq(params, [("q", "a;\"b"), ("a", "b")])
  assert_eq(mime_value("a;\"b"), "\"a;\\\"b\"")
}

///|
extern "js" fn cyclic_fixture(value : Int32) -> JSValue =
  #| value => {
  #|   const data = { value, map: new Map() };
  #|   data.map.set(data, new Set([data]));
  #|   return data;
  #| }

///|
test "deep equality matches paired back edges across maps and sets" {
  assert_true(
    deep_equal(cyclic_fixture(1), cyclic_fixture(1), true, false, true, tag),
  )
  assert_false(
    deep_equal(cyclic_fixture(1), cyclic_fixture(2), true, false, true, tag),
  )
}

///|
test "nested tests use independent bounded queues" {
  let suite = test_queue(2)
  assert_eq(suite.take(), -1)
  for i in 1..=3 {
    assert_eq(suite.register(), i)
  }
  assert_eq(suite.take(), 0)
  assert_eq(suite.take(), 1)
  assert_eq(suite.take(), -1)
  suite.complete()
  assert_eq(suite.take(), 2)
  suite.complete()
  assert_false(suite.idle())
  suite.complete()
  assert_true(suite.idle())
}

///|
test "todo failures and expected failures do not fail the suite" {
  let summary = FixedArray::make(7, 0)
  let todo = test_outcome(false, false, true, false, false)
  let expected = test_outcome(false, false, false, true, false)
  assert_false(record_test(summary, false, todo))
  assert_false(record_test(summary, false, expected))
  assert_true(record_test(summary, false, "fail"))
  assert_true(record_test(summary, true, "fail"))
  assert_eq(summary[0], 3)
  assert_eq(summary[1], 1)
  assert_eq(summary[2], 1)
  assert_eq(summary[3], 1)
  assert_eq(summary[6], 1)
}

///|
test "mock timers respect order, intervals and cancellation" {
  let clock = mock_clock(123.0)
  let one = clock.schedule(5.0, false)
  let interval = clock.schedule(3.0, true)
  let immediate = clock.schedule(0.0, false)
  assert_eq(clock.pop(), immediate)
  assert_eq(clock.pop(), 0)
  assert_eq(clock.last(), 128.0)
  clock.now = 130.0
  assert_eq(clock.pop(), interval)
  assert_eq(clock.pop(), one)
  assert_eq(clock.pop(), interval)
  clock.timers.remove(interval)
  clock.now = 140.0
  assert_eq(clock.pop(), 0)
}
