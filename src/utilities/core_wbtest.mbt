///|
test "format consumes arguments in order and preserves unmatched specifiers" {
  let args = ["one", "two", "extra"]
  let render = (i, spec) => spec + args[i]
  assert_eq(format_args("%d %% %s %q", 3, render), "done % stwo %q extra")
  assert_eq(format_args("%% %s %%", 0, render), "%% %s %%")
  assert_eq(inspect_symbol("Symbol(a'b\n)"), "Symbol(a\\'b\\n)")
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
test "RegExp rendering keeps escapes together and rotates group colors" {
  let starts : FixedArray[String] = ["0", "1", "2", "3", "4"]
  let ends : FixedArray[String] = [" ", " ", " ", " ", " "]
  assert_eq(
    highlight_regexp("/(\\d{2})[a-z]/iu", starts, ends),
    "0/ 1( 3\\d 2{ 42 2} 1) 1[ 2a 3- 2z 1] 0/ 1iu ",
  )
  assert_eq(highlight_regexp("/a/", [], []), "/a/")
}

///|
test "an expected timeout reports a pass but cancels the run" {
  let status = test_outcome(false, false, false, true, true)
  let totals : FixedArray[Int32] = [0, 0, 0, 0, 0, 0, 0]
  assert_eq(test_marker(status), "✔")
  assert_true(record_test(totals, false, status))
  assert_eq(totals[4], 1)
  assert_eq(totals[3], 0)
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
    deep_equal(
      cyclic_fixture(1),
      cyclic_fixture(1),
      true,
      false,
      true,
      tag,
      same,
    ),
  )
  assert_false(
    deep_equal(
      cyclic_fixture(1),
      cyclic_fixture(2),
      true,
      false,
      true,
      tag,
      same,
    ),
  )
}

///|
test "nested tests use independent bounded queues" {
  let suite = test_queue(2)
  assert_eq(suite.take(), -1)
  for i in 1..<=3 {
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

///|
test "assertion source is bounded by the call at the given column" {
  inspect(assertion_expression("assert(false)", 0), content="assert(false)")
  inspect(assertion_expression("let n = 0; a.ok(n)", 13), content="a.ok(n)")
  inspect(
    assertion_expression("x(1); a.ok(fn(')')); b()", 10),
    content="a.ok(fn(')'))",
  )
  inspect(assertion_expression("  .ok(false);", 5), content="ok(false)")
  inspect(assertion_expression("  strict.ok(", 11), content="strict.ok(")
  inspect(assertion_expression("x(1);", 6), content="")
}

///|
test "diff finds a shortest path and preserves insertion order" {
  assert_eq(diff_ops(["a", "b", "c"], ["a", "c", "d"]), [0, 1, 0, -1])
  assert_eq(diff_ops(["a", "b"], ["b", "a"]), [1, 0, -1])
  assert_eq(diff_ops([], ["a"]), [-1])
  assert_eq(diff_ops([], []), [])
  let long = FixedArray::make(1030, "a")
  long[900] = "b"
  let path = diff_ops(long, ["b"])
  assert_eq(path.length(), 1030)
  assert_eq(path[900], 0)
}

///|
test "snapshot reader accepts escaped data but not expressions or executable code" {
  let data = "\n\u0060\\${name}\n"
  let text = snapshot_entry("first", data) +
    "\n" +
    snapshot_entry("label 1", "ok")
  let read : Array[String] = []
  let emit = (name, value) => read.push(name + value)
  assert_true(snapshot_read(text, emit))
  assert_eq(read, ["first" + data, "label 1ok"])
  assert_false(
    snapshot_read("exports[\u0060x\u0060] = \u0060${x}\u0060;", emit),
  )
  assert_false(snapshot_read("throw new Error()", emit))
}

///|
test "URL patterns separate URL punctuation from regexp and parameter syntax" {
  let values : Map[String, String] = Map([])
  let set = (k, v) => values[k] = v
  assert_true(pattern_split("https://:host.example/:id(\\d+)?#tag", false, set))
  assert_eq(values["hostname"], ":host.example")
  assert_eq(values["pathname"], "/:id(\\d+)?")
  assert_eq(values["hash"], "tag")
  let names : Array[String] = []
  let mut display = ""
  let finish = (value, _, _) => display = value
  assert_true(
    pattern_compile("pathname", "/:x/:sub?", name => names.push(name), finish),
  )
  assert_eq(names, ["x", "sub"])
  assert_eq(display, "/:x/:sub?")
  assert_false(pattern_compile("pathname", "/:x/:x", _ => (), finish))
}

///|
test "debounce leading calls and a trailing flush open independent windows" {
  let window = debounce_window(true, true)
  assert_eq(window.offer(), "invoke")
  assert_false(window.close(true))
  assert_eq(window.offer(), "queue")
  assert_eq(window.offer(), "replace")
  assert_true(window.close(true))
  assert_eq(window.offer(), "invoke")
  assert_false(window.close(false))
  assert_eq(window.offer(), "invoke")
}

///|
test "fixed and rolling throttle windows release slots independently of promises" {
  let fixed = throttle_window(2, 40, false, 3, 1)
  let rolling = throttle_window(2, 40, true, 3, 1)
  for w in [fixed, rolling] {
    assert_eq(w.offer(0, 0), "invoke")
    w.begin(0)
    assert_eq(w.offer(10, 0), "invoke")
    w.begin(10)
    assert_eq(w.wait(25), 15.0)
    assert_eq(w.offer(25, 0), "queue")
    assert_eq(w.offer(25, 1), "drop")
    assert_eq(w.wait(40), 0.0)
    w.begin(40)
    assert_eq(w.wait(41), -1.0)
    w.running -= 1
  }
  assert_eq(fixed.wait(41), 0.0)
  assert_eq(rolling.wait(41), 9.0)
  rolling.reset()
  assert_eq(rolling.wait(41), 0.0)
  assert_eq(rolling.running, 2)
}

///|
extern "js" fn sparse_fixture(size : Int32, index : Int32) -> JSValue =
  #| (size, index) => {
  #|   const items = new Array(size);
  #|   items[index] = 5;
  #|   return items;
  #| }

///|
test "partial array comparisons match present elements without scanning holes" {
  let a = sparse_fixture(150_000_000, 149_000_000)
  let b = sparse_fixture(100_000_000, 100)
  let c = sparse_fixture(150_000_000, 100)
  assert_true(deep_equal(a, b, true, true, false, tag, same))
  assert_false(deep_equal(b, a, true, true, false, tag, same))
  assert_false(deep_equal(a, c, true, false, true, tag, same))
}

///|
test "legacy opaque schemes resolve the first path component as an authority" {
  assert_eq(legacy_join_path("a/b", "../c", false, true), "c")
  assert_eq(legacy_join_path("a/b", "../../c", false, false), "../c")
  assert_eq(legacy_address("/example.org/x", true), ["example.org", "/x"])
  assert_eq(legacy_address("local@example.org", false), [
    "local@example.org", "",
  ])
  assert_eq(legacy_parts("\u0008coap://[::1]\u0008", false)[5], "/")
}

///|
test "test ids are per run and exclusive selection keeps parents visible" {
  let selection = test_selection()
  assert_eq(selection.allocate_id(false), 1)
  assert_true(selection.visible(false, false, false, false))
  assert_eq(selection.allocate_id(true), 2)
  assert_false(selection.visible(false, false, false, false))
  assert_true(selection.visible(false, false, false, true))
  assert_true(selection.visible(false, false, true, false))
  assert_false(selection.visible(false, true, true, false))
  assert_eq(test_selection().allocate_id(false), 1)
}

///|
test "tag predicates bind not, and, or with literal dots and wildcard runs" {
  let program = compile_tag_filter("db OR (Node.* && !!FAST) and not slow")
  assert_eq(program.error, "")
  assert_true(program.accept(["db"]))
  assert_true(program.accept(["node.js", "fast"]))
  assert_false(program.accept(["node-js", "fast"]))
  assert_false(program.accept(["node.js", "fast", "slow"]))
  assert_true(compile_tag_filter("not *").accept([]))
  assert_true(compile_tag_filter("!not d**b").accept(["db"]))
  assert_true(compile_tag_filter("İ*").accept(["i\u0307dev"]))
  assert_false(compile_tag_filter("DB").accept(["DB"]))
  assert_true(tag_validation("u\u00a0v") != "")
  assert_true(tag_validation("aNd") != "")
  assert_eq(tag_validation("file$🔖"), "")
}

///|
test "tag parser reports UTF-16 positions and malformed group boundaries" {
  for expr in ["a b", "a & b", "(a", "()", "a)", "!", "a or not", "a or (b"] {
    assert_true(compile_tag_filter(expr).error != "")
  }
  assert_eq(
    compile_tag_filter("🔖 &&").error,
    "unexpected token 'EOF' at position 5",
  )
  assert_eq(compile_tag_filter("((x)").error, "expected ')' at position 4")
  assert_eq(compile_tag_filter("x y").error, "unexpected token at position 2")
}

///|
test "test order selects a shard first and draws without replacement" {
  let positions = []
  test_files(10, 1, 2, true, 1, i => positions.push(i))
  assert_eq(positions, [6, 0, 4, 8, 2])
  positions.clear()
  test_files(7, 3, 3, false, 0, i => positions.push(i))
  assert_eq(positions, [2, 5])
  test_files(1, 3, 3, true, 1, i => positions.push(i))
  assert_eq(positions, [2, 5])
  assert_eq(test_draw(0).pick(3), 0)
  assert_eq(test_draw(1).pick(3), 1)
  assert_eq(test_draw(2).pick(3), 2)
  let draw = test_draw(1)
  assert_eq(draw.pick(1), 0)
  assert_eq(draw.pick(3), 1)
}

///|
test "inspection aligns numeric columns without measuring escape characters" {
  let cells : FixedArray[String] = ["1", "20", "3", "4", "50", "6", "7", "..."]
  let widths : FixedArray[Int32] = [1, 2, 1, 1, 2, 1, 1]
  let rows = inspect_rows(cells, widths, 7, 80.0, 3.0, true)
  assert_true(rows == [" 1, 20, 3, 4", "50,  6, 7", "..."])
  assert_true(inspect_rows(cells, widths, 7, 10.0, 3.0, false) == cells)
}

///|
test "URL positions count separators and preserve absent components" {
  let auth = url_positions(
    "https:", "//", "a", "b", "example.org", "80", "/", "?", "#",
  )
  assert_true(auth == [6, 9, 11, 23, 26, 27, 28, 2])
  let path = url_positions("foo:", "", "", "", "", "", "//path", "", "")
  assert_true(path == [4, 4, 4, 4, 6, -1, -1, 1])
}

///|
test "inspection budget counts output independently per indentation level" {
  let over = inspect_budget()
  assert_false(over(2, 0x08000000))
  assert_false(over(4, 90))
  assert_true(over(2, 1))
  assert_true(over(4, 0x7fffffff))
}

///|
test "dotenv literal quotes, empty export and multiline separators" {
  let entries = []
  parse_env(
    "export A=\nB= \t\nC=3\n=K=ok\nA=\u0060x\ny\u0060\nD='left#tail\nE=after",
    (key, value) => entries.push((key, value)),
  )
  assert_eq(entries, [
    ("export A", ""),
    ("B", "C=3"),
    ("K", "ok"),
    ("A", "x\ny"),
    ("D", "'left#tail"),
    ("E", "after"),
  ])
}

///|
test "snapshot keys round-trip UTF-16 code units without evaluating the file" {
  let keys : Array[String] = []
  let emit = (name, _) => keys.push(name)
  let text = snapshot_line("\\r\\n\\t\\b\\f\\\"\\u1234", "ok") +
    snapshot_line("\\ud800", "ok")
  assert_true(snapshot_read(text, emit))
  assert_eq(keys[0], "\r\n\t\u0008\u000c\"\u1234")
  assert_eq(keys[1].length(), 1)
  assert_eq(keys[1][0].to_int(), 0xd800)
  assert_false(snapshot_read(snapshot_line("\\u12eg", "bad"), emit))
  assert_false(snapshot_read(snapshot_line("\\u123", "bad"), emit))
  assert_false(snapshot_read(snapshot_line("a", "${foo}"), emit))
}
