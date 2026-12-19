///|
/// Each QuickJS realm owns its own dispatch table. Native ids can move to
/// another realm, but a listener and its pending job never cross a thread.
#external
priv type Value

///|
priv struct Entry {
  deliver : (String, Value, Value) -> Unit
  mut referenced : Bool
  mut listening : Bool
  mut started : Bool
}

///|
extern "js" fn host_control() -> (Int32, Int32) -> Unit =
  #| () => globalThis.__nodeMbt.host.workerPort

///|
extern "js" fn inbox_id() -> Int32 =
  #| () => globalThis.__nodeMbt.host.workerInbox

///|
extern "js" fn expose(
  open : (Int32, Bool, (String, Value, Value) -> Unit) -> Unit,
  change_ref : (Int32, Bool) -> Unit,
  has_ref : (Int32) -> Bool,
  start : (Int32) -> Unit,
  listening : (Int32, Bool) -> Unit,
  release : (Int32, Bool) -> Unit,
  receive : (String, Int32, Value, Value) -> Unit,
  request : ((Int32) -> Unit) -> Int32,
  acknowledge : (Int32, Int32) -> Unit,
  flags : (
    FixedArray[String],
    Bool,
    (String) -> Unit,
    (String) -> Unit,
    (String) -> Unit,
  ) -> Int32,
) -> Unit =
  #| (open, changeRef, hasRef, start, listening, release, receive, request, acknowledge, flags) => {
  #|   globalThis.__nodeMbt.workerCore = {
  #|     open, changeRef, hasRef, start, listening, release, receive, request, acknowledge, flags
  #|   };
  #| }

///|
pub fn install() -> Unit {
  install_locks()
  install_usage()
  let entries : Map[Int32, Entry] = Map([])
  let control = host_control()
  let inbox = inbox_id()
  let pending : Map[Int32, (Int32) -> Unit] = Map([])
  let mut sequence = 0
  fn change_ref(id : Int32, referenced : Bool) -> Unit {
    if entries.get(id) is Some(entry) && entry.referenced != referenced {
      entry.referenced = referenced
      control(id, if referenced { 1 } else { 2 })
    }
  }
  fn start(id : Int32) -> Unit {
    if entries.get(id) is Some(entry) && !entry.started {
      entry.started = true
      control(id, 3)
    }
  }
  fn listening(id : Int32, active : Bool) -> Unit {
    guard entries.get(id) is Some(entry) && entry.listening != active else {
      return
    }
    entry.listening = active
    // The first message handler starts the port and refs its loop. Adding
    // another handler must not undo an explicit unref() by the application.
    change_ref(id, active)
    if active {
      start(id)
    } else if entry.started {
      entry.started = false
      control(id, 4)
    }
  }
  expose(
    (id, worker, deliver) => {
      entries.set(id, {
        deliver,
        referenced: worker,
        listening: worker,
        started: worker,
      })
    },
    change_ref,
    id => entries.get(id) is Some(entry) && entry.referenced,
    start,
    listening,
    (id, close) => {
      if entries.contains(id) {
        entries.remove(id)
        // After transfer the id may already belong to a different thread.
        if close {
          control(id, 0)
        }
      }
    },
    (kind, id, data, ports) => {
      if entries.get(id) is Some(entry) {
        defer (if kind == "exit" || kind == "close" { entries.remove(id) })
        (entry.deliver)(kind, data, ports)
      }
    },
    callback => {
      // A directed send is complete when the recipient ran its handler.
      // Keep the loop alive until all acknowledgements or timeouts arrive.
      if pending.is_empty() {
        control(inbox, 1)
      }
      sequence = if sequence == 2147483647 { 1 } else { sequence + 1 }
      while sequence == 0 || pending.contains(sequence) {
        sequence = if sequence == 2147483647 { 1 } else { sequence + 1 }
      }
      pending.set(sequence, callback)
      sequence
    },
    (sequence, status) => {
      if pending.get(sequence) is Some(callback) {
        pending.remove(sequence)
        if pending.is_empty() {
          control(inbox, 2)
        }
        callback(status)
      }
    },
    worker_flags,
  )
}
