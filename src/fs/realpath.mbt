///|
/// Walk POSIX components in order: a ".." after a link must apply to
/// its target, and even a component followed by ".." can fail lstat.
priv struct Realpath {
  mut path : String
  mut offset : Int32
  mut current : String
  hard : Map[String, Bool]
  mut special : Bool
}

///|
fn Realpath::new(path : String) -> Realpath {
  { path, offset: 0, current: "", hard: Map([]), special: false, }
}

///|
fn Realpath::parent(self : Realpath) -> String {
  match self.current.rev_before("/") {
    Some(directory) => directory.to_owned()
    None => ""
  }
}

///|
/// An empty result signals completion. The final normalized pathname is
/// computed from the expanded path, not from a partially inspected prefix.
fn Realpath::next(self : Realpath) -> String {
  let path = self.path
  while self.offset < path.length() {
    let start = self.offset
    while self.offset < path.length() && path[self.offset] != '/' {
      self.offset += 1
    }
    let part = path[start:self.offset]
    if self.offset < path.length() {
      self.offset += 1
    }
    if part.is_empty() || part == "." {
      continue
    }
    if part == ".." {
      self.current = self.parent()
      continue
    }
    self.current = self.current + "/" + part.to_owned()
    if !self.hard.contains(self.current) {
      return self.current
    }
    // A pipe or socket link may expand to a kernel-generated name that
    // cannot be looked up again (for example, an open pipe under procfs).
    if self.special {
      break
    }
  }
  ""
}

///|
fn Realpath::follow(self : Realpath, target : String, special : Bool) -> Unit {
  let link = if target.has_prefix("/") {
    target
  } else {
    self.parent() + "/" + target
  }
  self.path = if self.offset == self.path.length() {
    link
  } else {
    link + "/" + self.path[self.offset:].to_owned()
  }
  self.special = special
  self.current = ""
  self.offset = 0
}

///|
extern "js" fn bind_realpath(
  create : (String) -> Realpath,
  next : (Realpath) -> String,
  keep : (Realpath) -> Unit,
  follow : (Realpath, String, Bool) -> Unit,
  path : (Realpath) -> String,
) -> Unit =
  #| (create, next, keep, follow, path) => {
  #|   globalThis.__nodeMbt.fsRealpathCore = { create, next, keep, follow, path };
  #| }

///|
fn install_realpath() -> Unit {
  bind_realpath(
    Realpath::new,
    Realpath::next,
    cursor => { cursor.hard[cursor.current] = true },
    Realpath::follow,
    cursor => cursor.path,
  )
}
