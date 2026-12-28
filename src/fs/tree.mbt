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
    if destination == 2 && !force && fail_exists {
      return "exists"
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
  if source == 3 {
    return "symlink"
  }
  if destination != 0 && !force {
    return if fail_exists { "exists" } else { "skip" }
  }
  "copy"
}

///|
/// The unfiltered cpSync walk uses filesystem operations directly. A
/// destination entry and its target can have different types. In particular
/// copying a link verbatim never replaces an existing entry, even when the
/// entry is a dangling link and its target has type zero.
fn sync_copy_collision(
  source : Int32,
  destination : Int32,
  target : Int32,
  same_target : Bool,
  follows_link : Bool,
  verbatim : Bool,
) -> String {
  if source == 3 {
    if verbatim || target == 0 || destination == 2 {
      return "occupiedParent"
    }
    if destination == 1 {
      return "occupiedEntry"
    }
  } else if source == 2 && target != 2 {
    return if follows_link { "descend" } else { "occupiedEntry" }
  } else if source == 1 && !follows_link {
    if target == 2 {
      return "invalidParent"
    }
    if same_target {
      return "sameTarget"
    }
  }
  "continue"
}

///|
fn descendant(parent : String, child : String) -> Bool {
  parent.length() < child.length() &&
  (parent == "/" || child[parent.length()] == '/') &&
  child.has_prefix(parent)
}

///|
/// Compare the targets of two links before replacing the existing link.
/// Directory ancestry is significant in both directions. A file link can
/// normally be replaced by another link to the same file.
fn link_step(
  source : String,
  destination : String,
  source_dir : Bool,
  destination_dir : Bool,
) -> String {
  if source_dir && (source == destination || descendant(source, destination)) {
    return "linkInside"
  }
  if destination_dir &&
    (source == destination || descendant(destination, source)) {
    return "linkOutside"
  }
  "replace"
}

///|
extern "js" fn bind_tree(
  step : (Int32, Int32, Bool, Bool, Bool, Bool, Bool) -> String,
  collision : (Int32, Int32, Int32, Bool, Bool, Bool) -> String,
  descendant : (String, String) -> Bool,
  link : (String, String, Bool, Bool) -> String,
) -> Unit =
  #| (step, collision, descendant, link) => {
  #|   globalThis.__nodeMbt.fsTreeCore = { step, collision, descendant, link };
  #| }

///|
fn install_tree() -> Unit {
  bind_tree(copy_step, sync_copy_collision, descendant, link_step)
}
