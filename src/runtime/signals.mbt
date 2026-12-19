///|
/// A process can listen for both names of a signal (e.g. SIGABRT and
/// SIGIOT). A native watcher must survive removal of just one alias.
priv struct SignalSubscriptions {
  names : Map[String, Int32]
  counts : Map[Int32, Int32]
}

///|
fn SignalSubscriptions::new() -> SignalSubscriptions {
  { names: {}, counts: {}, }
}

///|
fn SignalSubscriptions::add(
  self : SignalSubscriptions,
  name : String,
  number : Int32,
) -> Bool {
  if self.names.contains(name) {
    return false
  }
  let prior = self.counts.get(number).unwrap_or(0)
  self.names[name] = number
  self.counts[number] = prior + 1
  prior == 0
}

///|
fn SignalSubscriptions::remove(
  self : SignalSubscriptions,
  name : String,
) -> Bool {
  guard self.names.get(name) is Some(number) else { return false }
  self.names.remove(name)
  let remaining = self.counts[number] - 1
  if remaining == 0 {
    self.counts.remove(number)
    true
  } else {
    self.counts[number] = remaining
    false
  }
}

///|
extern "js" fn publish_signals(
  add : (String, Int32) -> Bool,
  remove : (String) -> Bool,
  broadcast : (Int32, (String) -> Unit) -> Unit,
) -> Unit =
  #| (add, remove, broadcast) => {
  #|   globalThis.__nodeMbt.signals = {add, remove, broadcast};
  #| }

///|
fn install_signals() -> Unit {
  let state = SignalSubscriptions::new()
  publish_signals(
    (name, number) => state.add(name, number),
    name => state.remove(name),
    (number, emit) => {
      let names = []
      for key, value in state.names {
        if value == number {
          names.push(key)
        }
      }
      names.each(emit)
    },
  )
}

///|
test "signal aliases share a watcher until the last name is removed" {
  let state = SignalSubscriptions::new()
  assert_true(state.add("SIGABRT", 6))
  assert_false(state.add("SIGIOT", 6))
  assert_true(state.add("SIGINT", 2))
  assert_false(state.add("SIGINT", 2))
  assert_false(state.remove("SIGIOT"))
  assert_true(state.remove("SIGABRT"))
  assert_false(state.remove("SIGABRT"))
  assert_true(state.remove("SIGINT"))
}
