///|
/// libuv reports exit before, after, or between the two pipe EOFs. The JS
/// close event additionally waits until each Readable has drained its queue.
priv struct ChildState {
  mut remaining : Int
  mut delivered : Bool
}

///|
fn child_state(stdout : Bool, stderr : Bool) -> ChildState {
  let expected = 1 + (if stdout { 1 } else { 0 }) + (if stderr { 1 } else { 0 })
  { remaining: expected, delivered: false }
}

///|
fn child_arrive(state : ChildState) -> Bool {
  if state.delivered {
    return false
  }
  state.remaining -= 1
  if state.remaining == 0 {
    state.delivered = true
    return true
  }
  false
}

///|
fn stdio_mode(name : String, fd : Int) -> Int {
  match name {
    "ignore" => -2
    "pipe" | "overlapped" => -1
    "inherit" => fd
    _ => -3
  }
}

///|
extern "js" fn expose_child(
  state : (Bool, Bool) -> ChildState,
  arrive : (ChildState) -> Bool,
  stdio : (String, Int) -> Int,
) -> Unit =
  #| (state, arrive, stdio) => { globalThis.__nodeMbt.child = {state, arrive, stdio}; }

///|
fn install_child() -> Unit {
  expose_child(child_state, child_arrive, stdio_mode)
}

///|
test "a child closes only after both pipes and native handle teardown" {
  let state = child_state(true, true)
  assert_false(child_arrive(state))
  assert_false(child_arrive(state))
  assert_true(child_arrive(state))
  assert_false(child_arrive(state))
  assert_true(child_arrive(child_state(false, false)))
}
