///|
/// These actions run after the next-tick queue and the engine's microtask
/// queue are empty. Only the guest can decide whether a listener handled
/// the rejection. The return value requests an exit code, not an early exit.
fn dispatch_rejection(
  mode : String,
  notify : () -> Bool,
  escalate : () -> Bool,
  warn : () -> Unit,
) -> Bool {
  if mode == "strict" {
    if escalate() && !notify() {
      warn()
    }
    return false
  }
  let handled = notify()
  match mode {
    "throw" => if !handled { ignore(escalate()) }
    "warn" => warn()
    "warn-with-error-code" =>
      if !handled {
        warn()
        return true
      }
    _ => ()
  }
  false
}

///|
fn rejection_mode_valid(mode : String) -> Bool {
  match mode {
    "strict" | "throw" | "none" | "warn" | "warn-with-error-code" => true
    _ => false
  }
}

///|
extern "js" fn install_rejection_policy(
  dispatch : (String, () -> Bool, () -> Bool, () -> Unit) -> Bool,
  valid : (String) -> Bool,
) -> Unit =
  #| (dispatch, valid) => { globalThis.__nodeMbt.rejectionPolicy = {dispatch, valid}; }

///|
test "only strict mode escalates before a rejection listener runs" {
  fn plan(mode : String, consumes : Bool, recovers : Bool) -> (String, Bool) {
    let calls = StringBuilder()
    let status = dispatch_rejection(
      mode,
      () => { calls.write_string("event "); consumes },
      () => { calls.write_string("fatal "); recovers },
      () => calls.write_string("warn "),
    )
    (calls.to_string(), status)
  }
  assert_eq(plan("throw", false, false), ("event fatal ", false))
  assert_eq(plan("throw", true, true), ("event ", false))
  assert_eq(plan("strict", true, false), ("fatal ", false))
  assert_eq(plan("strict", true, true), ("fatal event ", false))
  assert_eq(plan("strict", false, true), ("fatal event warn ", false))
  assert_eq(plan("warn", true, true), ("event warn ", false))
  assert_eq(plan("warn-with-error-code", false, true), ("event warn ", true))
  assert_eq(plan("warn-with-error-code", true, true), ("event ", false))
  assert_eq(plan("none", false, false), ("event ", false))
  assert_false(rejection_mode_valid("ignore"))
}
