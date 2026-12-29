///|
/// An open memory file has a private cursor. Its current size belongs to the
/// entry, so append operations must consult it after other handles write.
priv struct VirtualCursor {
  mut position : Double
  mut closed : Bool
  readable : Bool
  writable : Bool
  append : Bool
}

///|
fn VirtualCursor::new(
  readable : Bool,
  writable : Bool,
  append : Bool,
) -> VirtualCursor {
  { position: 0.0, closed: false, readable, writable, append, }
}

///|
fn VirtualCursor::check(
  self : VirtualCursor,
  write : Bool,
  read_only : Bool,
) -> String {
  if self.closed || (write && !self.writable) || (!write && !self.readable) {
    return "EBADF"
  }
  if write && read_only {
    return "EROFS"
  }
  ""
}

///|
fn VirtualCursor::offset(
  self : VirtualCursor,
  specified : Double,
  current : Bool,
  write : Bool,
  size : Double,
) -> Double {
  if write && self.append {
    size
  } else if current {
    self.position
  } else {
    specified
  }
}

///|
/// Verify a replacement before unlinking either entry. Both parent paths
/// have been resolved by the provider, including any intermediate links.
fn virtual_rename(
  directory : Bool,
  source : String,
  destination_parent : String,
  same : Bool,
  exists : Bool,
  other_directory : Bool,
  nonempty : Bool,
) -> String {
  if directory &&
    (source == destination_parent || descendant(source, destination_parent)) {
    return "EINVAL"
  }
  if same {
    return "same"
  }
  if exists {
    if directory != other_directory {
      return if directory { "ENOTDIR" } else { "EISDIR" }
    }
    if other_directory && nonempty {
      return "ENOTEMPTY"
    }
  }
  "move"
}

///|
/// Choose which layer should receive an open operation. Reading always
/// retains the visible source. Updating a lower file copies it up unless
/// O_TRUNC and O_CREAT allow us to replace it with an empty file directly.
fn virtual_open_layer(
  index : Int32,
  writable : Bool,
  create : Bool,
  exclusive : Bool,
  truncate : Bool,
  read_only : Bool,
) -> String {
  if index >= 0 && create && exclusive {
    return "EEXIST"
  }
  if !writable && index >= 0 {
    return "source"
  }
  if !writable && !create {
    return "ENOENT"
  }
  if read_only {
    return "EROFS"
  }
  if index < 0 && !create {
    return "ENOENT"
  }
  if index == 0 {
    return "source"
  }
  if index > 0 && !(truncate && create) {
    return "copy"
  }
  "create"
}

///|
// Inputs have already been normalized by the platform path operations.
fn virtual_within(root : String, file : String) -> Bool {
  root == file || descendant(root, file)
}

///|
extern "js" fn bind_vfs(
  cursor : (Bool, Bool, Bool) -> VirtualCursor,
  position : (VirtualCursor) -> Double,
  seek : (VirtualCursor, Double) -> Unit,
  closed : (VirtualCursor) -> Bool,
  close : (VirtualCursor) -> Unit,
  check : (VirtualCursor, Bool, Bool) -> String,
  offset : (VirtualCursor, Double, Bool, Bool, Double) -> Double,
  rename : (Bool, String, String, Bool, Bool, Bool, Bool) -> String,
  open_layer : (Int32, Bool, Bool, Bool, Bool, Bool) -> String,
  within : (String, String) -> Bool,
) -> Unit =
  #| (cursor, position, seek, closed, close, check, offset, rename, openLayer, within) => {
  #|   globalThis.__nodeMbt.virtualFsCore = { cursor, position, seek, closed, close, check, offset, rename, openLayer, within };
  #| }

///|
fn install_vfs() -> Unit {
  bind_vfs(
    VirtualCursor::new,
    cursor => cursor.position,
    (cursor, value) => cursor.position = value,
    cursor => cursor.closed,
    cursor => cursor.closed = true,
    VirtualCursor::check,
    VirtualCursor::offset,
    virtual_rename,
    virtual_open_layer,
    virtual_within,
  )
}
