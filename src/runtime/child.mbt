///|
/// libuv reports exit before, after, or between the two pipe EOFs. The JS
/// close event additionally waits until each Readable has drained its queue.
priv struct ChildState {
  mut remaining : Int32
  mut delivered : Bool
}

///|
fn child_state(stdout : Bool, stderr : Bool, ipc : Bool) -> ChildState {
  let expected = 1 + (if stdout { 1 } else { 0 }) + (if stderr { 1 } else { 0 })
  // An explicit local disconnect closes the pipe without consuming its
  // remote EOF. Only an EOF counts towards the parent's close event.
  { remaining: expected + (if ipc { 1 } else { 0 }), delivered: false, }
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
fn stdio_mode(name : String, fd : Int32) -> Int32 {
  match name {
    "ignore" => -2
    "pipe" | "overlapped" => -1
    "inherit" => fd
    _ => -3
  }
}

///|
extern "js" fn expose_child(
  state : (Bool, Bool, Bool) -> ChildState,
  arrive : (ChildState) -> Bool,
  stdio : (String, Int32) -> Int32,
) -> Unit =
  #| (state, arrive, stdio) => { globalThis.__nodeMbt.child = {state, arrive, stdio}; }

///|
fn install_child() -> Unit {
  expose_child(child_state, child_arrive, stdio_mode)
  expose_ipc(ipc_state, ipc_ref, ipc_send, ipc_finish)
  expose_frame(FrameReader::new, FrameReader::prefix, FrameReader::take)
}

///|
/// Advanced IPC uses a four-byte, network-order byte count. Read the
/// header incrementally, without allocating a declared frame up front.
priv struct FrameReader {
  mut bytes : Int32
  mut remaining : Int32
}

///|
fn FrameReader::new() -> FrameReader {
  { bytes: 0, remaining: 0, }
}

///|
fn FrameReader::prefix(self : FrameReader, byte : Int32) -> Int32 {
  if self.bytes >= 4 || byte < 0 || byte > 255 {
    return -2
  }
  self.remaining = (self.remaining << 8) | byte
  self.bytes += 1
  if self.bytes < 4 {
    -1
  } else if self.remaining <= 0 {
    // JS array buffer offsets must fit a positive signed host length.
    -2
  } else {
    self.remaining
  }
}

///|
fn FrameReader::take(self : FrameReader, available : Int32) -> Int32 {
  if self.bytes < 4 || available <= 0 || self.remaining <= 0 {
    return 0
  }
  let take = self.remaining.min(available)
  self.remaining -= take
  if self.remaining == 0 {
    self.bytes = 0
  }
  take
}

///|
extern "js" fn expose_frame(
  reader : () -> FrameReader,
  prefix : (FrameReader, Int32) -> Int32,
  take : (FrameReader, Int32) -> Int32,
) -> Unit =
  #| (reader, prefix, take) => Object.assign(globalThis.__nodeMbt.ipc, {reader, prefix, take})

///|
test "advanced IPC survives a split header and a coalesced next frame" {
  let reader = FrameReader::new()
  assert_eq(reader.prefix(0), -1)
  assert_eq(reader.prefix(1), -1)
  assert_eq(reader.prefix(0), -1)
  assert_eq(reader.take(19), 0)
  assert_eq(reader.prefix(1), 65537)
  assert_eq(reader.take(65536), 65536)
  assert_eq(reader.take(99), 1)
  assert_eq(reader.prefix(128), -1)
  assert_eq(reader.prefix(0), -1)
  assert_eq(reader.prefix(0), -1)
  assert_eq(reader.prefix(0), -2)
}

///|
test "a child closes only after both pipes and native handle teardown" {
  let state = child_state(true, true, false)
  assert_false(child_arrive(state))
  assert_false(child_arrive(state))
  assert_true(child_arrive(state))
  assert_false(child_arrive(state))
  assert_true(child_arrive(child_state(false, false, false)))
  let fork = child_state(false, false, true)
  assert_false(child_arrive(fork))
  assert_true(child_arrive(fork))
}

///|
/// A parent stays alive until disconnect, a forked child only while it has
/// listeners. An explicit ref/unref overrides listener-based decisions.
priv struct IpcState {
  parent : Bool
  mut forced : Bool?
  mut listeners : Int32
  mut awaiting_handle : Bool
  mut disconnecting : Bool
}

///|
fn ipc_state(parent : Bool) -> IpcState {
  { parent, forced: None, listeners: 0, awaiting_handle: false, disconnecting: false, }
}

///|
fn ipc_ref(state : IpcState, delta : Int32, force : Int32) -> Bool {
  if force >= 0 {
    state.forced = Some(force == 1)
  }
  state.listeners = (state.listeners + delta).max(0)
  state.forced.unwrap_or(state.parent || state.listeners > 0)
}

///|
fn ipc_send(state : IpcState, transfer : Bool, queued : Double) -> Bool {
  if transfer {
    state.awaiting_handle = true
  }
  queued < 131072.0
}

///|
fn ipc_finish(state : IpcState, request : Bool) -> Bool {
  if request {
    state.disconnecting = true
  } else {
    state.awaiting_handle = false
  }
  state.disconnecting && !state.awaiting_handle
}

///|
extern "js" fn expose_ipc(
  start : (Bool) -> IpcState,
  refs : (IpcState, Int32, Int32) -> Bool,
  send : (IpcState, Bool, Double) -> Bool,
  finish : (IpcState, Bool) -> Bool,
) -> Unit =
  #| (start, refs, send, finish) => {
  #|   globalThis.__nodeMbt.ipc = {start, refs, send, finish};
  #| }

///|
test "fork IPC waits for handle delivery, not ordinary application writes" {
  let state = ipc_state(false)
  assert_false(ipc_ref(state, 0, -1))
  assert_true(ipc_ref(state, 1, -1))
  assert_false(ipc_ref(state, -1, -1))
  assert_true(ipc_ref(state, 0, 1))
  assert_true(ipc_send(state, false, 4096.0))
  assert_false(ipc_send(state, false, 131072.0))
  assert_true(ipc_finish(state, true))
  let fork = ipc_state(true)
  assert_true(ipc_send(fork, true, 0.0))
  assert_false(ipc_finish(fork, true))
  assert_true(ipc_finish(fork, false))
}
