///|
/// Ownership moves exactly once. Seal a stack before calling user code so
/// recursive dispose is harmless and registration during cleanup is rejected.
priv struct DisposalStack {
  mut entries : Array[Value]
  mut disposed : Bool
}

///|
fn DisposalStack::seal(self : DisposalStack) -> Bool {
  if self.disposed {
    return false
  }
  self.disposed = true
  true
}

///|
fn DisposalStack::transfer(self : DisposalStack) -> DisposalStack {
  let entries = self.entries
  self.entries = []
  self.disposed = true
  { entries, disposed: false, }
}

///|
fn DisposalStack::next(self : DisposalStack) -> Value {
  match self.entries.pop() {
    Some(callback) => callback
    None => empty_read()
  }
}

///|
extern "js" fn disposal_methods(
  disposed : () -> Bool,
  register : (Value) -> Unit,
  transfer : () -> Value,
  seal : () -> Bool,
  next : () -> Value,
) -> Value =
  #| (disposed, register, move, seal, next) => ({disposed, register, move, seal, next})

///|
fn DisposalStack::api(self : DisposalStack) -> Value {
  disposal_methods(
    () => self.disposed,
    callback => self.entries.push(callback),
    () => self.transfer().api(),
    () => self.seal(),
    () => self.next(),
  )
}

///|
fn disposal_stack() -> Value {
  let stack : DisposalStack = { entries: [], disposed: false, }
  stack.api()
}

///|
extern "js" fn bind_disposal_stack(create : () -> Value) -> Unit =
  #| create => { globalThis.__nodeMbt.eventsCore.disposalStack = create; }
