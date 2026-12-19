///|
/// Browser files and their parent directories share the resolver's path
/// spelling. Reject ambiguous trees before reading code or calling a provider.
priv struct VirtualFiles {
  types : Map[String, Int32]
  children : Map[String, Array[String]]
}

///|
fn VirtualFiles::new() -> VirtualFiles {
  { types: { "/": 2 }, children: { "/": [] } }
}

///|
fn VirtualFiles::add(self : VirtualFiles, file : String) -> Bool {
  if file.contains("\u0000") || file == "/" || file != absolute("/", file) {
    return false
  }
  let mut child = file
  let mut kind = 1
  while child != "/" {
    match self.types.get(child) {
      Some(existing) => return existing == kind
      None => ()
    }
    let parent = directory(child)
    if self.types.get(parent) == Some(1) {
      return false
    }
    self.types[child] = kind
    if kind == 2 && !self.children.contains(child) {
      self.children[child] = []
    }
    if !self.children.contains(parent) {
      self.children[parent] = []
    }
    let start = if parent == "/" { 1 } else { parent.length() + 1 }
    self.children[parent].push(child[start:].to_owned())
    child = parent
    kind = 2
  }
  true
}

///|
fn VirtualFiles::names(self : VirtualFiles, parent : String) -> FixedArray[String] {
  let names = self.children.get(parent).unwrap_or([])
  names.sort()
  FixedArray::from_array(names)
}

///|
extern "js" fn publish_virtual_files(
  add : (String) -> Bool,
  kind : (String) -> Int32,
  names : (String) -> FixedArray[String],
) -> Unit =
  #| (add, kind, names) => { globalThis.__nodeMbt.files = {add, kind, names}; }

///|
fn install_virtual_files() -> Unit {
  let files = VirtualFiles::new()
  publish_virtual_files(
    path => files.add(path),
    path => files.types.get(path).unwrap_or(0),
    path => files.names(path),
  )
}

///|
test "virtual files expose sorted direct children, not descendants" {
  let files = VirtualFiles::new()
  assert_true(files.add("/app/文.json"))
  assert_true(files.add("/app/lib/start.js"))
  assert_true(files.add("/app/lib/start.js"))
  assert_eq(files.names("/app").length(), 2)
  assert_eq(files.names("/app")[0], "lib")
  assert_eq(files.names("/app")[1], "文.json")
  assert_eq(files.names("/")[0], "app")
  assert_eq(files.types.get("/app/lib/start.js"), Some(1))
  assert_eq(files.types.get("/app/lib"), Some(2))
  for name in ["/", "/app", "/app/文.json/more", "relative", "/a/", "/a/../c", "/a//c", "/a\u0000"] {
    assert_false(files.add(name))
  }
}
