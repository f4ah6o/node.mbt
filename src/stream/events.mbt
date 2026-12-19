///|
/// JS owns the listener references. Event keys may be symbols, names inherited
/// from Object.prototype or arbitrary property keys, so avoid coercing to String.
#external
priv type Value

///|
extern "js" fn event_list(obj : Value, name : Value) -> FixedArray[Value] =
  #| (obj, name) => {
  #|   const slot = obj._events?.[name];
  #|   return !slot ? [] : typeof slot === "function" ? [slot] : slot;
  #| }

///|
extern "js" fn event_keys(obj : Value) -> FixedArray[Value] =
  #| (obj) => obj._events ? Reflect.ownKeys(obj._events).filter(key => obj._events[key] !== undefined) : []

///|
extern "js" fn event_replace(
  obj : Value,
  name : Value,
  list : FixedArray[Value],
) -> Unit =
  #| (obj, name, list) => {
  #|   const events = obj._events ?? (obj._events = Object.create(null));
  #|   const existed = !!events[name];
  #|   if (list.length === 0) {
  #|     if (existed) {
  #|       delete events[name];
  #|       obj._eventsCount--;
  #|     }
  #|   } else {
  #|     if (!existed) obj._eventsCount = (obj._eventsCount || 0) + 1;
  #|     if (events[name]?.warned && list.length > 1) list.warned = true;
  #|     events[name] = list.length === 1 ? list[0] : list;
  #|   }
  #| }

///|
extern "js" fn raw_matches(raw : Value, callback : Value) -> Bool =
  #| (raw, callback) => raw === callback || raw.listener === callback

///|
extern "js" fn notify(
  emitter : Value,
  notification : String,
  name : Value,
  callback : Value,
) -> Unit =
  #| (emitter, notification, name, callback) => {
  #|   if (emitter._events?.[notification])
  #|     emitter.emit(notification, name, callback.listener || callback);
  #| }

///|
extern "js" fn is_remove_event(name : Value) -> Bool =
  #| (name) => name === 'removeListener'

///|
extern "js" fn watches_removal(emitter : Value) -> Bool =
  #| emitter => !!emitter._events?.removeListener

///|
extern "js" fn reset_events(emitter : Value) -> Unit =
  #| emitter => { emitter._events = Object.create(null); emitter._eventsCount = 0; }

///|
extern "js" fn is_error_event(name : Value) -> Bool =
  #| (name) => name === 'error'

///|
extern "js" fn check_for_leak(
  emitter : Value,
  name : Value,
  list : FixedArray[Value],
  warn : Value,
) -> Unit =
  #| (emitter, name, list, warn) => {
  #|   if (!list.warned) warn(emitter, name, list);
  #| }

///|
extern "js" fn invoke(
  dispatcher : Value,
  emitter : Value,
  listener : Value,
  name : Value,
  args : Value,
) -> Unit =
  #| (dispatch, emitter, listener, name, args) => dispatch(emitter, listener, name, args)

///|
extern "js" fn unhandled(throw_error : Value, args : Value) -> Unit =
  #| (throwError, args) => throwError(args[0])

///|
/// Copy on mutation rather than dispatch. A callback can remove or insert
/// listeners, even by recursively emitting the same event.
fn event_add(
  emitter : Value,
  name : Value,
  raw : Value,
  prepend : Bool,
  warn : Value,
) -> Unit {
  notify(emitter, "newListener", name, raw)
  // newListener may have replaced the entire listener table.
  let current = event_list(emitter, name)
  let n = current.length()
  let next = FixedArray::make(n + 1, raw)
  let offset = if prepend { 1 } else { 0 }
  for i in 0..<n {
    next[i + offset] = current[i]
  }
  event_replace(emitter, name, next)
  if n > 0 {
    check_for_leak(emitter, name, next, warn)
  }
}

///|
fn event_remove(emitter : Value, name : Value, callback : Value) -> Unit {
  let current = event_list(emitter, name)
  let mut pos = current.length() - 1
  while pos >= 0 {
    let raw = current[pos]
    if raw_matches(raw, callback) {
      let next = FixedArray::makei(current.length() - 1, fn(i) {
        current[if i < pos { i } else { i + 1 }]
      })
      event_replace(emitter, name, next)
      notify(emitter, "removeListener", name, raw)
      return
    }
    pos -= 1
  }
}

///|
fn remove_group(emitter : Value, name : Value) -> Unit {
  if !watches_removal(emitter) {
    event_replace(emitter, name, [])
    return
  }
  let list = event_list(emitter, name)
  let mut i = list.length()
  while i > 0 {
    i -= 1
    event_remove(emitter, name, list[i])
  }
}

///|
fn remove_all(emitter : Value, name : Value, every : Bool) -> Unit {
  if !every {
    remove_group(emitter, name)
    return
  }
  if !watches_removal(emitter) {
    reset_events(emitter)
    return
  }
  let keys = event_keys(emitter)
  for key in keys {
    if !is_remove_event(key) {
      remove_group(emitter, key)
    }
  }
  for key in keys {
    if is_remove_event(key) {
      remove_group(emitter, key)
    }
  }
  // A removeListener callback may itself add new listeners while iterating.
  reset_events(emitter)
}

///|
fn event_emit(
  emitter : Value,
  name : Value,
  args : Value,
  dispatch : Value,
  throw_error : Value,
) -> Bool {
  let list = event_list(emitter, name)
  if list.length() == 0 {
    if is_error_event(name) {
      unhandled(throw_error, args)
    }
    return false
  }
  for listener in list {
    invoke(dispatch, emitter, listener, name, args)
  }
  true
}

///|
extern "js" fn bind_events(
  add : (Value, Value, Value, Bool, Value) -> Unit,
  remove : (Value, Value, Value) -> Unit,
  clear : (Value, Value, Bool) -> Unit,
  emit : (Value, Value, Value, Value, Value) -> Bool,
  list : (Value, Value) -> FixedArray[Value],
  keys : (Value) -> FixedArray[Value],
) -> Unit =
  #| (add, remove, clear, emit, list, keys) => {
  #|   globalThis.__nodeMbt.eventsCore = { add, remove, clear, emit, list, keys };
  #| }

///|
pub fn install() -> Unit {
  install_streams()
  install_lifecycle()
  install_iter()
  bind_web_queue(web_queue)
  bind_map_queue(map_queue)
  bind_web_transfer(web_transfer)
  bind_events(
    event_add, event_remove, remove_all, event_emit, event_list, event_keys,
  )
  bind_disposal_stack(disposal_stack)
}
