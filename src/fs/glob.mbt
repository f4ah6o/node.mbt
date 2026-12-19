///|
/// One cursor represents every viable position after consuming the current
/// path. A globstar can stay in place or pass through without consuming a
/// component. Combining these choices prevents duplicate directory walks.
priv struct GlobCursor {
  tokens : FixedArray[String]
  active : FixedArray[Bool]
  mut matched : Bool
  mut subtree : Bool
  mut directory : Bool
  mut globstar : Bool
}

///|
fn GlobCursor::new(tokens : FixedArray[String]) -> GlobCursor {
  let cursor = {
    tokens,
    active: FixedArray::make(tokens.length() + 1, false),
    matched: false,
    subtree: false,
    directory: false,
    globstar: false,
  }
  cursor.active[0] = true
  cursor.close()
  cursor
}

///|
fn GlobCursor::close(self : GlobCursor) -> Unit {
  let n = self.tokens.length()
  self.matched = self.active[n]
  for i, token in self.tokens {
    if !self.active[i] {
      continue
    }
    self.subtree = true
    if token == "**" {
      self.globstar = true
      if i + 1 == n {
        self.directory = true
      } else {
        self.active[i + 1] = true
      }
    }
  }
}

///|
fn GlobCursor::advance(
  self : GlobCursor,
  component : String,
  matches : (String, String) -> Bool,
) -> GlobCursor {
  let n = self.tokens.length()
  let next = {
    tokens: self.tokens,
    active: FixedArray::make(n + 1, false),
    matched: false,
    subtree: false,
    directory: false,
    globstar: false,
  }
  for i, token in self.tokens {
    if !self.active[i] {
      continue
    }
    if token == "**" {
      if !component.has_prefix(".") {
        next.active[i] = true
        if i + 1 == n {
          next.active[n] = true
        }
      }
    } else if matches(component, token) {
      next.active[i + 1] = true
    }
  }
  next.close()
  next
}

///|
extern "js" fn bind_glob(
  create : (FixedArray[String]) -> GlobCursor,
  advance : (GlobCursor, String, (String, String) -> Bool) -> GlobCursor,
  matched : (GlobCursor) -> Bool,
  subtree : (GlobCursor) -> Bool,
  directory : (GlobCursor) -> Bool,
  globstar : (GlobCursor) -> Bool,
) -> Unit =
  #| (create, advance, matched, subtree, directory, globstar) => {
  #|   globalThis.__nodeMbt.fsGlobCore = { create, advance, matched, subtree, directory, globstar };
  #| }

///|
fn install_glob() -> Unit {
  bind_glob(
    GlobCursor::new,
    GlobCursor::advance,
    cursor => cursor.matched,
    cursor => cursor.subtree,
    cursor => cursor.directory,
    cursor => cursor.globstar,
  )
}
