///|
/// Several Tracing objects and the command line can own the same category.
/// Keep ownership separate from the comma-separated groups on each event.
priv struct TraceCategories {
  owners : Map[String, Int32]
}

///|
fn TraceCategories::new() -> TraceCategories {
  { owners: {}, }
}

///|
fn TraceCategories::change(
  self : TraceCategories,
  category : String,
  enable : Bool,
) -> Unit {
  if category.is_empty() {
    return
  }
  let count = self.owners.get_or_default(category, 0)
  if enable {
    self.owners[category] = count + 1
  } else if count > 1 {
    self.owners[category] = count - 1
  } else {
    self.owners.remove(category)
  }
}

///|
fn TraceCategories::active(self : TraceCategories, group : String) -> Bool {
  group.split(",").any(token => self.owners.contains(token.to_owned()))
}

///|
fn TraceCategories::list(self : TraceCategories) -> String {
  let names = self.owners.keys().to_array()
  names.sort_by(String::lexical_compare)
  names.join(",")
}

///|
fn trace_filename(pattern : String, pid : String, rotation : String) -> String {
  pattern
  .replace_all(old="${pid}", new=pid)
  .replace_all(old="${rotation}", new=rotation)
}

///|
extern "js" fn install_trace_api(
  change : (String, Bool) -> Unit,
  active : (String) -> Bool,
  list : () -> String,
  file : (String, String, String) -> String,
) -> Unit =
  #| (change, active, list, file) => {
  #|   globalThis.__nodeMbt.traceCore = { change, active, list, file };
  #| }

///|
fn install_traces() -> Unit {
  let state = TraceCategories::new()
  install_trace_api(
    (name, enable) => state.change(name, enable),
    group => state.active(group),
    () => state.list(),
    trace_filename,
  )
  let lifetimes = TraceLifetimes::new()
  bind_trace_operations(
    (id, name) => lifetimes.types[id] = name,
    (id, closing) => lifetimes.lookup(id, closing),
    () => lifetimes.types.clear(),
    directory_op,
    trace_sync_name,
    trace_async_name,
  )
}

///|
/// Each async resource owns one lifetime event. Its callbacks share the
/// resource's id, and destroy removes it even if another callback is pending.
priv struct TraceLifetimes {
  types : Map[Int32, String]
}

///|
fn TraceLifetimes::new() -> TraceLifetimes {
  { types: {}, }
}

///|
fn TraceLifetimes::lookup(
  self : TraceLifetimes,
  id : Int32,
  closing : Bool,
) -> String {
  guard self.types.get(id) is Some(name) else { return "" }
  if closing {
    self.types.remove(id)
    return name
  }
  name + "_CALLBACK"
}

///|
fn directory_op(op : String) -> Bool {
  match op {
    "opendir" | "closedir" | "readdir" => true
    _ => false
  }
}

///|
fn trace_sync_name(op : String) -> String {
  if directory_op(op) {
    "fs_dir.sync." + op
  } else if op == "scandir" {
    "fs.sync.readdir"
  } else {
    "fs.sync." + op
  }
}

///|
fn trace_async_name(op : String) -> String {
  match op {
    "readFileJob" => "read"
    "writeFileJob" => "write"
    _ => op
  }
}

///|
extern "js" fn bind_trace_operations(
  init : (Int32, String) -> Unit,
  lookup : (Int32, Bool) -> String,
  reset : () -> Unit,
  directory : (String) -> Bool,
  sync_name : (String) -> String,
  async_name : (String) -> String,
) -> Unit =
  #| (init, lookup, reset, directory, syncName, asyncName) => {
  #|   Object.assign(globalThis.__nodeMbt.traceCore, { init, lookup, reset, directory, syncName, asyncName });
  #| }
