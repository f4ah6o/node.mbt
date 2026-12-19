///|
/// A transferred TransformStream shares a MessagePort between two independent
/// pipes. Keep a port referenced only for outstanding consumer requests, and
/// close it once both pipes finish, even if one aborted during a pending pull.
priv struct TransferPipe {
  mut open : Bool
  mut waiting : Bool
}

///|
priv struct Transfer {
  read : TransferPipe
  write : TransferPipe
}

///|
fn new_transfer(kind : String) -> Transfer {
  {
    read: { open: kind != "writable", waiting: false, },
    write: { open: kind != "readable", waiting: false, },
  }
}

///|
fn Transfer::pipe(self : Transfer, read : Bool) -> TransferPipe {
  if read {
    self.read
  } else {
    self.write
  }
}

///|
fn Transfer::waiting(self : Transfer, read : Bool, pending : Bool) -> Unit {
  let pipe = self.pipe(read)
  pipe.waiting = pipe.open && pending
}

///|
fn Transfer::finish(self : Transfer, read : Bool) -> Unit {
  let pipe = self.pipe(read)
  pipe.open = false
  pipe.waiting = false
}

///|
fn Transfer::action(self : Transfer) -> String {
  if !self.read.open && !self.write.open {
    "close"
  } else if self.read.waiting || self.write.waiting {
    "ref"
  } else {
    "unref"
  }
}

///|
extern "js" fn transfer_methods(
  active : (Bool) -> Bool,
  waiting : (Bool, Bool) -> Unit,
  finish : (Bool) -> Unit,
  action : () -> String,
) -> Value =
  #| (active, waiting, finish, action) => ({ active, waiting, finish, action })

///|
fn web_transfer(kind : String) -> Value {
  let state = new_transfer(kind)
  transfer_methods(
    read => state.pipe(read).open,
    (read, pending) => state.waiting(read, pending),
    read => state.finish(read),
    () => state.action(),
  )
}

///|
extern "js" fn bind_web_transfer(factory : (String) -> Value) -> Unit =
  #| factory => { globalThis.__nodeMbt.streamCore.webTransfer = factory; }

///|
test "a terminal event on one pipe cannot release the wait on its peer" {
  let transfer = new_transfer("transform")
  inspect(transfer.action(), content="unref")
  transfer.waiting(true, true)
  transfer.waiting(false, true)
  transfer.finish(true)
  inspect(transfer.action(), content="ref")
  transfer.waiting(false, false)
  inspect(transfer.action(), content="unref")
  transfer.finish(false)
  transfer.waiting(true, true)
  inspect(transfer.action(), content="close")
  let single = new_transfer("readable")
  single.finish(true)
  inspect(single.action(), content="close")
}
