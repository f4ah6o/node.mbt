///|
/// Each suite and test owns an ordered child queue. Capacity is independent
/// per parent so awaiting a nested test never consumes its parent's slot.
priv struct TestQueue {
  limit : Int32
  mut cursor : Int32
  mut active : Int32
  mut count : Int32
}

///|
fn test_queue(limit : Int32) -> TestQueue {
  { limit, cursor: 0, active: 0, count: 0, }
}

///|
fn TestQueue::register(self : TestQueue) -> Int32 {
  self.count += 1
  self.count
}

///|
fn TestQueue::take(self : TestQueue) -> Int32 {
  if self.active >= self.limit || self.cursor == self.count {
    return -1
  }
  self.active += 1
  self.cursor += 1
  self.cursor - 1
}

///|
fn TestQueue::complete(self : TestQueue) -> Unit {
  self.active -= 1
}

///|
fn TestQueue::idle(self : TestQueue) -> Bool {
  self.active == 0 && self.cursor == self.count
}

///|
/// Identifiers follow declaration order, not execution order. An exclusive
/// test selects its ancestors and filters unrelated tests across this run.
priv struct TestSelection {
  mut next : Int32
  mut exclusive : Bool
}

///|
fn test_selection() -> TestSelection {
  { next: 1, exclusive: false, }
}

///|
fn TestSelection::allocate_id(self : TestSelection, only : Bool) -> Int32 {
  let id = self.next
  self.next += 1
  self.exclusive = self.exclusive || only
  id
}

///|
fn TestSelection::visible(
  self : TestSelection,
  require_only : Bool,
  disabled : Bool,
  parent_match : Bool,
  child_match : Bool,
) -> Bool {
  !disabled &&
  (!(self.exclusive || require_only) || parent_match || child_match)
}

///|
fn test_outcome(
  ok : Bool,
  skipped : Bool,
  todo : Bool,
  expected : Bool,
  cancelled : Bool,
) -> String {
  if skipped {
    "skipped"
  } else if todo {
    if ok {
      "todo"
    } else {
      "todo-failed"
    }
  } else if cancelled {
    if expected {
      "expected-cancellation"
    } else {
      "cancelled"
    }
  } else if expected {
    if ok {
      "unexpected-pass"
    } else {
      "expected-failure"
    }
  } else if ok {
    "pass"
  } else {
    "fail"
  }
}

///|
/// Node reports suite counts separately. Child test failures propagate up
/// the tree but do not add an extra failed test for each enclosing suite.
fn record_test(
  summary : FixedArray[Int32],
  suite : Bool,
  status : String,
) -> Bool {
  let bucket = match status {
    "pass" | "expected-failure" => 2
    "fail" | "unexpected-pass" => 3
    "cancelled" | "expected-cancellation" => 4
    "skipped" => 5
    _ => 6
  }
  if suite {
    summary[1] += 1
  } else {
    summary[0] += 1
    summary[bucket] += 1
  }
  bucket == 3 || bucket == 4
}

///|
fn test_marker(status : String) -> String {
  match status {
    "skipped" => "﹣"
    "todo-failed" => "⚠"
    "fail" | "unexpected-pass" | "cancelled" => "✖"
    _ => "✔"
  }
}

///|
extern "js" fn bind_runner(
  selection : () -> TestSelection,
  allocate_id : (TestSelection, Bool) -> Int32,
  visible : (TestSelection, Bool, Bool, Bool, Bool) -> Bool,
  create : (Int32) -> TestQueue,
  register : (TestQueue) -> Int32,
  take : (TestQueue) -> Int32,
  complete : (TestQueue) -> Unit,
  idle : (TestQueue) -> Bool,
  outcome : (Bool, Bool, Bool, Bool, Bool) -> String,
  record : (FixedArray[Int32], Bool, String) -> Bool,
  marker : (String) -> String,
) -> Unit =
  #| (selection, declare, visible, create, register, take, complete, idle, outcome, record, marker) => {
  #|   globalThis.__nodeMbt.testCore = { selection, declare, visible, create, register, take, complete, idle, outcome, record, marker };
  #| }

///|
fn install_runner() -> Unit {
  bind_runner(
    test_selection,
    TestSelection::allocate_id,
    TestSelection::visible,
    test_queue,
    TestQueue::register,
    TestQueue::take,
    TestQueue::complete,
    TestQueue::idle,
    test_outcome,
    record_test,
    test_marker,
  )
}
