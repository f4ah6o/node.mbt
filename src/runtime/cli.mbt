///|
/// Default test discovery is relative to each requested directory. A
/// directory named "test" opts in all JS files below it.
fn test_file(file : String) -> Bool {
  guard file.rev_split_once(".") is Some((stem, ext)) &&
    (
      ext == "js" ||
      ext == "mjs" ||
      ext == "cjs" ||
      ext == "ts" ||
      ext == "mts" ||
      ext == "cts"
    ) else {
    return false
  }
  let parts = stem.split("/").collect()
  for component in parts[:parts.length() - 1] {
    if component == "node_modules" || component.has_prefix(".") {
      return false
    }
  }
  let name = parts[parts.length() - 1]
  !name.has_prefix(".") &&
  (
    name == "test" ||
    name.has_prefix("test-") ||
    name.has_suffix(".test") ||
    name.has_suffix("-test") ||
    name.has_suffix("_test") ||
    parts[:parts.length() - 1].contains("test")
  )
}

///|
extern "js" fn install_test_file(test_file : (String) -> Bool) -> Unit =
  #| select => { globalThis.__nodeMbt.isTestFile = select; }

///|
fn install_cli() -> Unit {
  install_test_file(test_file)
  expose_options(parse_environment)
}

///|
test "Node test default discovery excludes dependency and dot directories" {
  assert_true(test_file("unit.test.mjs"))
  assert_true(test_file("lib/test/sub/routine.cjs"))
  assert_true(test_file("lib/test-data.ts"))
  assert_false(test_file("a/node_modules/b/test/y.js"))
  assert_false(test_file("test/.backup/script.js"))
  assert_false(test_file("test/app.jsx"))
  assert_false(test_file("lib/testing.js"))
}

///|
/// NODE_OPTIONS uses literal spaces, double quotes and backslash escapes in
/// quotes. It is not a shell command. Preserve all other characters.
fn parse_environment(
  input : String,
  reject : (String) -> Unit,
) -> FixedArray[String] {
  let args : Array[String] = []
  let word = StringBuilder()
  let mut quoted = false
  let mut escape = false
  for c in input {
    if escape {
      word.write_char(c)
      escape = false
    } else if c == '\\' && quoted {
      escape = true
    } else if c == '"' {
      quoted = !quoted
    } else if c == ' ' && !quoted {
      if !word.is_empty() {
        args.push(word.to_string())
        word.reset()
      }
    } else {
      word.write_char(c)
    }
  }
  if escape {
    reject("invalid escape")
  } else if quoted {
    reject("unterminated string")
  }
  if !word.is_empty() {
    args.push(word.to_string())
  }
  FixedArray::from_array(args)
}

///|
extern "js" fn expose_options(
  parse : (String, (String) -> Unit) -> FixedArray[String],
) -> Unit =
  #| parse => {globalThis.__nodeMbt.parseOptions = parse}

///|
test "NODE_OPTIONS groups a double quoted value, without evaluating shell syntax" {
  let reject = reason => abort(reason)
  let input =
    #|  --require "./dir with spaces/entry.cjs" --conditions="tag \"x\""  $HOME
  let args = parse_environment(input, reject)
  assert_eq(args.length(), 4)
  assert_eq(args[1], "./dir with spaces/entry.cjs")
  assert_eq(args[2], "--conditions=tag \"x\"")
  assert_eq(args[3], "$HOME")
  let reasons : Array[String] = []
  ignore(parse_environment("--require \"bad", e => reasons.push(e)))
  ignore(parse_environment("\"bad\\", e => reasons.push(e)))
  assert_eq(reasons, ["unterminated string", "invalid escape"])
}
