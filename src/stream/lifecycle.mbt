///|
/// _readableState and _writableState are visible to JS subclasses. Read them
/// afresh after each user callback: user code may pause, end or destroy there.
#external
priv type State

///|
extern "js" fn State::flag(self : State, key : String) -> Bool =
  #| (state, key) => !!state[key]

///|
extern "js" fn State::set(self : State, key : String, value : Bool) -> Unit =
  #| (state, key, value) => { state[key] = value; }

///|
extern "js" fn State::count(self : State, key : String) -> Int =
  #| (state, key) => state[key]

///|
extern "js" fn State::present(self : State) -> Bool =
  #| state => !!state

///|
fn State::inactive(self : State) -> Bool {
  self.flag("destroyed") || self.flag("errored")
}

///|
fn begin_read(state : State, demand : Bool) -> Bool {
  if state.inactive() ||
    state.flag("reading") ||
    state.flag("ended") ||
    !state.flag("constructed") ||
    (!demand && !state.flag("needReadable")) {
    return false
  }
  state.set("reading", true)
  if state.count("length") == 0 {
    state.set("needReadable", true)
  }
  true
}

///|
fn push_action(state : State, front : Bool, eof : Bool) -> String {
  if state.inactive() {
    return "ignore"
  }
  if !front || eof {
    state.set("reading", false)
  }
  if eof {
    if state.flag("ended") {
      return "ignore"
    }
    state.set("ended", true)
    return "end"
  }
  if front && state.flag("endEmitted") {
    return "ERR_STREAM_UNSHIFT_AFTER_END_EVENT"
  }
  if !front && state.flag("ended") {
    return "ERR_STREAM_PUSH_AFTER_EOF"
  }
  if state.flag("flowing") && !state.flag("sync") && state.count("length") == 0 {
    "data"
  } else {
    "buffer"
  }
}

///|
fn claim_end(state : State) -> Bool {
  if state.inactive() ||
    !state.flag("ended") ||
    state.flag("endEmitted") ||
    state.count("length") > 0 {
    return false
  }
  state.set("endEmitted", true)
  true
}

///|
fn should_destroy(readable : State, writable : State) -> Bool {
  let read_done = !readable.present() ||
    (readable.flag("autoDestroy") && readable.flag("endEmitted"))
  let write_done = !writable.present() ||
    (writable.flag("autoDestroy") && writable.flag("finished"))
  read_done && write_done
}

///|
fn begin_finish(state : State) -> String {
  if !state.flag("ending") ||
    state.flag("finished") ||
    state.inactive() ||
    state.flag("writing") ||
    state.count("length") != 0 ||
    !state.flag("constructed") ||
    state.count("bufferedRequestCount") > 0 {
    return "wait"
  }
  if !state.flag("finalCalled") {
    state.set("finalCalled", true)
    return "final"
  }
  if !state.flag("prefinished") ||
    state.flag("finishScheduled") ||
    state.count("pendingcb") > 0 {
    return "wait"
  }
  state.set("finishScheduled", true)
  "finish"
}

///|
fn can_write(state : State) -> Bool {
  !state.inactive() &&
  state.flag("constructed") &&
  !state.flag("writing") &&
  state.count("corked") == 0 &&
  state.count("bufferedRequestCount") > 0
}

///|
extern "js" fn bind_lifecycle(
  begin_read : (State, Bool) -> Bool,
  push_action : (State, Bool, Bool) -> String,
  claim_end : (State) -> Bool,
  should_destroy : (State, State) -> Bool,
  begin_finish : (State) -> String,
  can_write : (State) -> Bool,
) -> Unit =
  #| (beginRead, pushAction, claimEnd, shouldDestroy, beginFinish, canWrite) => {
  #|   Object.assign(globalThis.__nodeMbt.streamCore,
  #|     { beginRead, pushAction, claimEnd, shouldDestroy, beginFinish, canWrite });
  #| }

///|
fn install_lifecycle() -> Unit {
  bind_lifecycle(begin_read, push_action, claim_end, should_destroy, begin_finish, can_write)
}
