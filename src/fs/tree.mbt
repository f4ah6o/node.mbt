///|
/// Decide how to handle an existing destination before any unlink or mkdir.
/// File categories are the UV_DIRENT_* values used by file_type().
fn copy_step(
  source : Int32,
  destination : Int32,
  same : Bool,
  descendant : Bool,
  recursive : Bool,
  force : Bool,
  fail_exists : Bool,
) -> String {
  if same {
    return "same"
  }
  if source == 2 {
    if destination != 0 && destination != 2 {
      return "directoryToFile"
    }
    if descendant {
      return "descendant"
    }
    if !recursive {
      return "isDirectory"
    }
    return if destination == 0 { "mkdir" } else { "merge" }
  }
  if destination == 2 {
    return "fileToDirectory"
  }
  if source == 4 {
    return "fifo"
  }
  if source == 5 {
    return "socket"
  }
  if source != 1 && source != 3 && source != 6 && source != 7 {
    return "unsupported"
  }
  if destination != 0 && !force {
    return if fail_exists { "exists" } else { "skip" }
  }
  if source == 3 {
    "symlink"
  } else {
    "copy"
  }
}

///|
fn descendant(parent : String, child : String) -> Bool {
  parent.length() < child.length() &&
  (parent == "/" || child[parent.length()] == '/') &&
  child.has_prefix(parent)
}

///|
extern "js" fn bind_tree(
  step : (Int32, Int32, Bool, Bool, Bool, Bool, Bool) -> String,
  descendant : (String, String) -> Bool,
) -> Unit =
  #| (step, descendant) => {
  #|   globalThis.__nodeMbt.fsTreeCore = { step, descendant };
  #| }

///|
fn install_tree() -> Unit {
  bind_tree(copy_step, descendant)
}
