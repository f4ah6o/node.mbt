///|
/// This resolver sees both the host filesystem and browser virtual files
/// through the same three operations. Package metadata is per instance.
priv struct Resolver {
  kind : (String) -> Int
  read : (String) -> String
  real : (String) -> String
  packages : Map[String, Map[String, Json]]
  conditions : Map[String, Bool]
}

///|
fn directory(path : String) -> String {
  match path.rev_before("/") {
    Some(head) if !head.is_empty() => head.to_owned()
    _ => "/"
  }
}

///|
fn absolute(base : String, id : String) -> String {
  let path = if id.has_prefix("/") { id } else { base + "/" + id }
  let parts : Array[String] = []
  for segment in path.split("/") {
    if segment.is_empty() || segment == "." {
      continue
    }
    if segment == ".." {
      ignore(parts.pop())
    } else {
      parts.push(segment.to_owned())
    }
  }
  "/" + parts.join("/")
}

///|
fn below(parent : String, suffix_ : String) -> String {
  if parent == "/" { "/" + suffix_ } else { parent + "/" + suffix_ }
}

///|
extern "js" fn loader_error(code : String, message : String) -> String =
  #| (code, message) => {throw Object.assign(new Error(message), {code})}

///|
fn Resolver::manifest(
  self : Resolver,
  root : String,
) -> Map[String, Json]? {
  if self.packages.get(root) is Some(fields) {
    return Some(fields)
  }
  let path = below(root, "package.json")
  if (self.kind)(path) != 1 {
    return None
  }
  let data = (self.read)(path)
  let parsed = try Some(@json.parse(data)) catch { _ => None }
  match parsed {
    Some(Object(fields)) => {
      self.packages[root] = fields
      Some(fields)
    }
    _ => {
      ignore(loader_error("ERR_INVALID_PACKAGE_CONFIG", "Invalid package config " + path))
      None
    }
  }
}

///|
fn Resolver::scope(self : Resolver, start : String) -> (String, Map[String, Json])? {
  let mut dir = start
  while !dir.has_suffix("/node_modules") {
    if self.manifest(dir) is Some(fields) {
      return Some((dir, fields))
    }
    if dir == "/" {
      break
    }
    dir = directory(dir)
  }
  None
}

///|
fn Resolver::format(self : Resolver, file : String) -> String {
  if file.has_suffix(".mjs") { return "module" }
  if file.has_suffix(".cjs") { return "commonjs" }
  if file.has_suffix(".json") { return "json" }
  if file.has_suffix(".node") { return "addon" }
  if self.scope(directory(file)) is Some((_, pkg)) &&
    pkg.get("type") is Some(String(kind)) &&
    (kind == "module" || kind == "commonjs") {
    return kind
  }
  "auto"
}

///|
fn Resolver::file(self : Resolver, path : String) -> String? {
  if (self.kind)(path) == 1 {
    return Some(path)
  }
  for ext in [".js", ".json", ".node"] {
    if (self.kind)(path + ext) == 1 {
      return Some(path + ext)
    }
  }
  None
}

///|
fn Resolver::as_directory(self : Resolver, path : String) -> String? {
  if (self.kind)(path) != 2 {
    return None
  }
  if self.manifest(path) is Some(fields) &&
    fields.get("main") is Some(String(main)) && main != "" {
    let dest = absolute(path, main)
    if self.file(dest) is Some(file) {
      return Some(file)
    }
    if self.file(below(dest, "index")) is Some(file) {
      return Some(file)
    }
  }
  self.file(below(path, "index"))
}

///|
fn package_parts(id : String) -> (String, String) {
  let parts = id.split("/").map(p => p.to_owned()).collect()
  let count = if id.has_prefix("@") && parts.length() >= 2 { 2 } else { 1 }
  let name = parts[:count].join("/")
  let sub = if count == parts.length() {
    "."
  } else {
    "./" + parts[count:].join("/")
  }
  (name, sub)
}

///|
/// Match in the order the author specified, including "default".
fn select_conditions(value : Json, esm : Bool, conditions : Map[String, Bool]) -> String? {
  match value {
    String(s) => Some(s)
    Null => Some("")
    Object(map) => {
      for key, item in map {
        if key == "default" || conditions.contains(key) ||
          key == (if esm { "import" } else { "require" }) {
          if select_conditions(item, esm, conditions) is Some(target) {
            return Some(target)
          }
        }
      }
      None
    }
    Array(items) => {
      for item in items {
        if select_conditions(item, esm, conditions) is Some(target) && target != "" {
          return Some(target)
        }
      }
      None
    }
    _ => None
  }
}

///|
fn find_target(value : Json, sub : String, esm : Bool, conditions : Map[String, Bool]) -> String? {
  if value is Object(fields) {
    if fields.get(sub) is Some(exact) {
      return select_conditions(exact, esm, conditions)
    }
    let mut subpaths = false
    let mut best = -1
    let mut best_len = 0
    let mut matched = None
    for key, item in fields {
      if key.has_prefix(".") || key.has_prefix("#") {
        subpaths = true
      }
      if key.split_once("*") is Some((head, tail)) &&
        sub.has_prefix(head) && sub.has_suffix(tail) &&
        head.length() + tail.length() < sub.length() &&
        (head.length() > best ||
        (head.length() == best && key.length() > best_len)) {
        best = head.length()
        best_len = key.length()
        let middle = sub[head.length():sub.length() - tail.length()]
        matched = select_conditions(item, esm, conditions).map(s => s.replace_all(old="*", new=middle))
      }
    }
    if subpaths {
      return matched
    }
  }
  if sub == "." { select_conditions(value, esm, conditions) } else { None }
}

///|
fn Resolver::missing(id : String, parent : String, esm : Bool) -> String {
  if esm {
    loader_error("ERR_MODULE_NOT_FOUND", "Cannot find module '" + id + "' imported from " + parent)
  } else {
    loader_error("MODULE_NOT_FOUND", "Cannot find module '" + id + "'")
  }
}

///|
fn Resolver::exact(self : Resolver, path : String, parent : String, esm : Bool) -> String {
  match (self.kind)(path) {
    1 => (self.real)(path)
    2 if esm => loader_error("ERR_UNSUPPORTED_DIR_IMPORT", "Directory import '" + path + "' is not supported")
    _ => Resolver::missing(path, parent, esm)
  }
}

///|
fn Resolver::mapped(
  self : Resolver,
  root : String,
  mapping : Json,
  sub : String,
  parent : String,
  esm : Bool,
  depth : Int,
) -> String {
  let internal = sub.has_prefix("#")
  guard find_target(mapping, sub, esm, self.conditions) is Some(target) && target != "" else {
    return if internal {
      loader_error("ERR_PACKAGE_IMPORT_NOT_DEFINED", "Package import '" + sub + "' is not defined in " + root)
    } else {
      loader_error("ERR_PACKAGE_PATH_NOT_EXPORTED", "Package subpath '" + sub + "' is not exported from " + root)
    }
  }
  if internal && !target.has_prefix(".") && !target.has_prefix("/") {
    return self.resolve(target, below(root, "package.json"), esm, depth + 1)
  }
  if !target.has_prefix("./") ||
    target[2:].split("/").any(seg => seg == ".." || seg == "." || seg == "node_modules") {
    return loader_error("ERR_INVALID_PACKAGE_TARGET", "Invalid package target '" + target + "'")
  }
  self.exact(absolute(root, target), parent, esm)
}

///|
fn Resolver::resolve(
  self : Resolver,
  id : String,
  parent : String,
  esm : Bool,
  depth : Int,
) -> String {
  if depth > 32 {
    return loader_error("ERR_INVALID_PACKAGE_TARGET", "Circular import map")
  }
  if id.has_prefix("node:") {
    return id
  }
  let base = directory(parent)
  if id.has_prefix("/") || id.has_prefix("./") || id.has_prefix("../") ||
    id == "." || id == ".." {
    let path = absolute(base, id)
    if !esm {
      if !id.has_suffix("/") && self.file(path) is Some(file) {
        return (self.real)(file)
      }
      if self.as_directory(path) is Some(file) {
        return (self.real)(file)
      }
    }
    return self.exact(path, parent, esm)
  }
  let (name, sub) = package_parts(id)
  if self.scope(base) is Some((root, pkg)) {
    if id.has_prefix("#") && pkg.get("imports") is Some(mapping) {
      return self.mapped(root, mapping, id, parent, esm, depth)
    }
    if pkg.get("name") is Some(String(own)) && own == name &&
      pkg.get("exports") is Some(exports_) && exports_ != @json.null {
      return self.mapped(root, exports_, sub, parent, esm, depth)
    }
  }
  if id.has_prefix("#") {
    return loader_error("ERR_PACKAGE_IMPORT_NOT_DEFINED", "Package import '" + id + "' is not defined")
  }
  let mut dir = base
  while true {
    let modules = below(dir, "node_modules")
    let root = below(modules, name)
    if self.manifest(root) is Some(pkg) &&
      pkg.get("exports") is Some(exports_) && exports_ != @json.null {
      return self.mapped(root, exports_, sub, parent, esm, depth)
    }
    let path = below(modules, id)
    if !esm && self.file(path) is Some(file) {
      return (self.real)(file)
    }
    if (self.kind)(path) != 0 {
      if (!esm || sub == ".") && self.as_directory(path) is Some(file) {
        return (self.real)(file)
      }
      if esm {
        return self.exact(path, parent, true)
      }
    }
    if dir == "/" {
      break
    }
    dir = directory(dir)
  }
  Resolver::missing(id, parent, esm)
}

///|
extern "js" fn publish_resolver(
  setup : (
    (String) -> Int,
    (String) -> String,
    (String) -> String,
  ) -> Unit,
) -> Unit =
  #| (setup) => {
  #|   const H = globalThis.__nodeMbt.host;
  #|   setup(H.kind, H.readText, H.realpath);
  #| }

///|
extern "js" fn bind_resolver(
  resolve : (String, String, Bool) -> String,
  format : (String) -> String,
  condition : (String, Bool) -> Unit,
) -> Unit =
  #| (resolve, format, condition) => {
  #|   const R = globalThis.__nodeMbt;
  #|   R.resolve = resolve;
  #|   R.format = format;
  #|   R.condition = condition;
  #| }

///|
fn install_resolver() -> Unit {
  publish_resolver((kind, read, real) => {
    let conditions = { "node": true, "node-addons": true, "module-sync": true }
    let r : Resolver = { kind, read, real, packages: {}, conditions }
    bind_resolver(
      (id, parent, esm) => r.resolve(id, parent, esm, 0),
      file => r.format(file),
      (key, enabled) => {
        if enabled {
          conditions[key] = true
        } else {
          conditions.remove(key)
        }
      },
    )
  })
}

///|
test "conditional exports preserve manifest order and match patterns by specificity" {
  let conditions = { "node": true, "development": true }
  let source =
    #|{".":{"development":"./debug.cjs","default":"./main.js"},"./*":"./all/*.js","./nested/*":"./lib/*.mjs"}
  let exports_ = @json.parse(source)
  assert_eq(find_target(exports_, ".", false, conditions), Some("./debug.cjs"))
  conditions.remove("development")
  assert_eq(find_target(exports_, ".", true, conditions), Some("./main.js"))
  assert_eq(find_target(exports_, "./nested/a", true, conditions), Some("./lib/a.mjs"))
}
