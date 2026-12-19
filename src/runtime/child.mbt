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
  expose_ipc(ipc_state, ipc_ref, ipc_send, ipc_finish)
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

///|
/// A parent stays alive until disconnect, a forked child only while it has
/// listeners. An explicit ref/unref overrides listener-based decisions.
priv struct IpcState {
  parent : Bool
  mut forced : Bool?
  mut listeners : Int
  mut pending : Int64
  mut disconnecting : Bool
}

///|
fn ipc_state(parent : Bool) -> IpcState {
  { parent, forced: None, listeners: 0, pending: 0, disconnecting: false }
}

///|
fn ipc_ref(state : IpcState, delta : Int, force : Int) -> Bool {
  if force >= 0 {
    state.forced = Some(force == 1)
  }
  state.listeners = (state.listeners + delta).max(0)
  state.forced.unwrap_or(state.parent || state.listeners > 0)
}

///|
fn ipc_send(state : IpcState, size : Int) -> Bool {
  state.pending += size.to_int64()
  state.pending < 131072
}

///|
fn ipc_finish(state : IpcState, size : Int) -> Bool {
  if size == 0 {
    state.disconnecting = true
  } else {
    state.pending -= size.to_int64()
  }
  state.disconnecting && state.pending == 0
}

///|
extern "js" fn expose_ipc(
  start : (Bool) -> IpcState,
  refs : (IpcState, Int, Int) -> Bool,
  send : (IpcState, Int) -> Bool,
  finish : (IpcState, Int) -> Bool,
) -> Unit =
  #| (start, refs, send, finish) => {
  #|   globalThis.__nodeMbt.ipc = {start, refs, send, finish};
  #| }

///|
test "fork IPC stays referenced for listeners and drains before disconnect" {
  let state = ipc_state(false)
  assert_false(ipc_ref(state, 0, -1))
  assert_true(ipc_ref(state, 1, -1))
  assert_false(ipc_ref(state, -1, -1))
  assert_true(ipc_ref(state, 0, 1))
  assert_true(ipc_send(state, 4096))
  assert_false(ipc_send(state, 131072))
  assert_false(ipc_finish(state, 0))
  assert_false(ipc_finish(state, 131072))
  assert_true(ipc_finish(state, 4096))
}
