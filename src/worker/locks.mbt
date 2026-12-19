///|
/// These combinations reject before the native queue is changed.
fn lock_problem(
  name : String,
  shared : Bool,
  if_available : Bool,
  steal : Bool,
  signal : Bool,
) -> String {
  if name.has_prefix("-") {
    "Lock name may not start with hyphen"
  } else if steal && if_available {
    "ifAvailable and steal are mutually exclusive"
  } else if shared && steal {
    "mode: \"shared\" and steal are mutually exclusive"
  } else if signal && (steal || if_available) {
    "signal cannot be used with steal or ifAvailable"
  } else {
    ""
  }
}

///|
extern "js" fn expose_locks(
  problem : (String, Bool, Bool, Bool, Bool) -> String,
  add : ((Bool) -> Unit) -> Int32,
  remove : (Int32) -> Unit,
  dispatch : (Int32) -> Unit,
  drain : (() -> Int32) -> Unit,
) -> Unit =
  #| (problem, add, remove, dispatch, drain) => {
  #|   globalThis.__nodeMbt.lockCore = { problem, add, remove, dispatch, drain };
  #| }

///|
/// Native requests carry only ids. Keep pending and held callbacks in
/// their owning agent. A negative event revokes a previously granted lock.
fn install_locks() -> Unit {
  let callbacks : Map[Int32, (Bool) -> Unit] = Map([])
  let mut current = 0
  let mut draining = false
  fn dispatch(event : Int32) -> Unit {
    let id = if event < 0 { -event } else { event }
    if callbacks.get(id) is Some(callback) {
      callback(event > 0)
    }
  }
  expose_locks(
    lock_problem,
    callback => {
      current = if current == 2147483647 { 1 } else { current + 1 }
      while callbacks.contains(current) {
        current = if current == 2147483647 { 1 } else { current + 1 }
      }
      callbacks.set(current, callback)
      current
    },
    id => callbacks.remove(id),
    dispatch,
    next => {
      // A synchronous callback may immediately release the lock and make
      // the next queued request eligible. Drain without recursive calls.
      if !draining {
        draining = true
        defer {
          draining = false
        }
        for event = next(); event != 0; event = next() {
          dispatch(event)
        }
      }
    },
  )
}
