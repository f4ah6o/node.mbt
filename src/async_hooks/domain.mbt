///|
/// Contexts captured by outstanding callbacks share the old stack. Never
/// shrink it in place when leaving a domain or entering an error handler.
fn domain_prefix(
  length : Int32,
  matches : (Int32) -> Bool,
  handler : Bool,
) -> Int32 {
  let mut i = length - 1
  if handler {
    // The innermost domain may be reentered several times consecutively.
    while i >= 0 && matches(i) {
      i -= 1
    }
    return i + 1
  }
  while i >= 0 {
    if matches(i) {
      return i
    }
    i -= 1
  }
  length
}

///|
extern "js" fn install_domains(
  prefix : (Int32, (Int32) -> Bool, Bool) -> Int32,
) -> Unit =
  #| prefix => {
  #|   globalThis.__nodeMbt.asyncCore.domainPrefix = (stack, target, handler) =>
  #|     prefix(stack.length, i => stack[i] === target, handler);
  #| }

///|
test "exit unwinds nested domains, handlers skip reentry only" {
  let stack = [1, 2, 3, 2, 2]
  inspect(domain_prefix(5, i => stack[i] == 2, true), content="3")
  inspect(domain_prefix(5, i => stack[i] == 2, false), content="4")
  inspect(domain_prefix(5, i => stack[i] == 3, false), content="2")
  inspect(domain_prefix(5, i => stack[i] == 0, false), content="5")
}
