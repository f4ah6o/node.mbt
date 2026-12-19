///|
/// A cancelled operation can still be running on a libuv worker. Its JS
/// consumer receives the cancellation immediately, but it remains an active
/// request until the native completion and the ensuing microtask checkpoint.
priv enum RequestState {
  Pending
  Cancelled
  Delivered
}

///|
priv struct Request[T] {
  owner : T
  resource : String
  mut state : RequestState
}

///|
priv struct Requests[T] {
  pending : Map[Int32, Request[T]]
  completed : Array[Int32]
  mut sequence : Int32
}

///|
fn[T] Requests::new() -> Requests[T] {
  { pending: {}, completed: [], sequence: 0, }
}

///|
fn[T] Requests::start(
  self : Requests[T],
  owner : T,
  resource : String,
) -> Int32 {
  self.sequence += 1
  while self.pending.contains(self.sequence) {
    self.sequence += 1
  }
  self.pending[self.sequence] = { owner, resource, state: Pending, }
  self.sequence
}

///|
fn[T] Requests::cancel(self : Requests[T], id : Int32) -> Bool {
  match self.pending.get(id) {
    Some(task) if task.state is Pending => {
      task.state = Cancelled
      true
    }
    _ => false
  }
}

///|
fn[T] Requests::finish(self : Requests[T], id : Int32) -> Bool {
  match self.pending.get(id) {
    None | Some({ state: Delivered, .. }) => false
    Some(task) => {
      let notify = task.state is Pending
      task.state = Delivered
      self.completed.push(id)
      notify
    }
  }
}

///|
fn[T] Requests::drain(self : Requests[T]) -> Unit {
  for id in self.completed {
    self.pending.remove(id)
  }
  self.completed.clear()
}

///|
fn[T] Requests::visit(
  self : Requests[T],
  visitor : (T, String) -> Unit,
) -> Unit {
  for _, request in self.pending {
    visitor(request.owner, request.resource)
  }
}

///|
#external
priv type RequestOwner

///|
extern "js" fn bind_requests(
  start : (RequestOwner, String) -> Int32,
  cancel : (Int32) -> Bool,
  finish : (Int32) -> Bool,
  discard : (Int32) -> Unit,
  drain : () -> Unit,
  visit : ((RequestOwner, String) -> Unit) -> Unit,
) -> Unit =
  #| (start, cancel, finish, discard, drain, visit) => {
  #|   globalThis.__nodeMbt.fsRequests = { start, cancel, finish, discard, drain, visit };
  #| }

///|
fn install_requests() -> Unit {
  let requests : Requests[RequestOwner] = Requests::new()
  bind_requests(
    (owner, name) => requests.start(owner, name),
    id => requests.cancel(id),
    id => requests.finish(id),
    id => requests.pending.remove(id),
    () => requests.drain(),
    callback => requests.visit(callback),
  )
}
