///|
/// Reruns identify a declaration by its source coordinates. A factory may
/// create several siblings at that same site. Count every declaration,
/// including failures, to keep later identifiers stable across attempts.
priv struct TestLocations {
  counts : Map[String, Int32]
}

///|
fn test_locations() -> TestLocations {
  { counts: {}, }
}

///|
fn TestLocations::next(
  self : TestLocations,
  file : String,
  line : Int32,
  column : Int32,
) -> String {
  let key = "\{file}:\{line}:\{column}"
  let index = self.counts.get(key).unwrap_or(0)
  self.counts[key] = index + 1
  if index == 0 {
    key
  } else {
    "\{key}:(\{index})"
  }
}

///|
/// A failing TODO does not fail the run, but still needs to be retried.
/// Saving the parent would incorrectly suppress that descendant.
fn may_record_test(status : String, children_passed : Bool) -> Bool {
  match status {
    "pass" | "todo" | "skipped" | "expected-failure" => children_passed
    _ => false
  }
}

///|
extern "js" fn bind_history(
  locations : () -> TestLocations,
  next : (TestLocations, String, Int32, Int32) -> String,
  record : (String, Bool) -> Bool,
) -> Unit =
  #| (locations, historyId, mayRecord) => {
  #|   Object.assign(globalThis.__nodeMbt.testCore, { locations, historyId, mayRecord });
  #| }

///|
fn install_history() -> Unit {
  bind_history(test_locations, TestLocations::next, may_record_test)
}

///|
test "reruns count all sibling declarations and propagate failed TODOs" {
  let locations = test_locations()
  inspect(locations.next("a.js", 8, 5), content="a.js:8:5")
  inspect(locations.next("a.js", 8, 5), content="a.js:8:5:(1)")
  inspect(locations.next("b.js", 8, 5), content="b.js:8:5")
  inspect(locations.next("a.js", 8, 5), content="a.js:8:5:(2)")
  assert_true(may_record_test("todo", true))
  assert_false(may_record_test("todo-failed", true))
  assert_false(may_record_test("pass", false))
}
