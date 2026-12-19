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
