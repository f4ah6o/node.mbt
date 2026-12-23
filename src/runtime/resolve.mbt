///|
/// This resolver sees both the host filesystem and browser virtual files
/// through the same three operations. Package metadata is per instance.
priv struct Resolver {
  kind : (String) -> Int32
  read : (String) -> String
  real : (String) -> String
  packages : Map[String, Map[String, Json]]
  conditions : Map[String, Bool]
  mut override_pkg : (String) -> String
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
  if parent == "/" {
    "/" + suffix_
  } else if parent.has_suffix("/") {
    parent + suffix_
  } else {
    parent + "/" + suffix_
  }
}

///|
extern "js" fn loader_error(code : String, message : String) -> String =
  #| (code, message) => {throw Object.assign(new Error(message), {code})}


///|
fn Resolver::native_manifest(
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
  let parsed = Some(@json.parse(data)) catch { _ => None }
  match parsed {
    Some(Object(fields)) => {
      self.packages[root] = fields
      Some(fields)
    }
    _ => {
      ignore(
        loader_error(
          "ERR_INVALID_PACKAGE_CONFIG",
          "Invalid package config " + path,
        ),
      )
      None
    }
  }
}

///|
fn Resolver::manifest(self : Resolver, root : String) -> Map[String, Json]? {
  let path = below(root, "package.json")
  let overridden = (self.override_pkg)(path)
  if overridden != "" {
    if overridden == "NONE" {
      return None
    }
    if overridden.has_prefix("JSON:") {
      let body = overridden[5:].to_owned()
      let parsed = Some(@json.parse(body)) catch { _ => None }
      match parsed {
        Some(Object(fields)) => return Some(fields)
        _ => return None
      }
    }
  }
  self.native_manifest(root)
}

///|
fn Resolver::scope(
  self : Resolver,
  start : String,
) -> (String, Map[String, Json])? {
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
  if file.has_suffix(".mjs") {
    return "module"
  }
  if file.has_suffix(".cjs") {
    return "commonjs"
  }
  if file.has_suffix(".json") {
    return "json"
  }
  if file.has_suffix(".node") {
    return "addon"
  }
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
/// Node's package reader ignores primitive `exports` values, so a manifest
/// with e.g. `"exports": 5` still uses legacy main lookup.
fn usable_exports(value : Json) -> Bool {
  match value {
    String(_) | Object(_) | Array(_) => true
    _ => false
  }
}

///|
/// Match the CJS loader's trailing-slash classification for a request.
fn trailing_path(id : String) -> Bool {
  id.has_suffix("/") ||
  id == "." ||
  id.has_suffix("/.") ||
  id == ".." ||
  id.has_suffix("/..")
}

///|
fn invalid_main(dest : String) -> String {
  loader_error(
    "MODULE_NOT_FOUND",
    "Cannot find module '" +
    dest +
    "'. Please verify that the package.json has a valid \"main\" entry",
  )
}

///|
priv enum DirectoryEntry {
  Found(String)
  Absent
  InvalidMain(String)
}

///|
fn Resolver::as_directory(self : Resolver, path : String) -> DirectoryEntry {
  if (self.kind)(path) != 2 {
    return Absent
  }
  if self.manifest(path) is Some(fields) &&
    fields.get("main") is Some(String(main)) &&
    main != "" {
    let dest = absolute(path, main)
    if self.file(dest) is Some(file) {
      return Found(file)
    }
    if self.file(below(dest, "index")) is Some(file) {
      return Found(file)
    }
    if self.file(below(path, "index")) is Some(file) {
      return Found(file)
    }
    return InvalidMain(dest)
  }
  match self.file(below(path, "index")) {
    Some(file) => Found(file)
    None => Absent
  }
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
/// Parse a bare ESM specifier the same way as Node's parsePackageName.
/// Scoped names must contain a slash after the scope, and package names may
/// not start with a dot or contain percent-encoding or backslashes.
fn esm_package_parts(id : String) -> (String, String)? {
  let first = id.find("/")
  let mut separator = match first {
    Some(index) => index
    None => -1
  }
  let mut valid = true
  if id.has_prefix("@") {
    if separator < 0 {
      valid = false
    } else {
      match id[separator + 1:].find("/") {
        Some(relative) => separator = separator + 1 + relative
        None => separator = -1
      }
    }
  }
  let name = if separator < 0 {
    id
  } else {
    id[:separator].to_owned()
  }
  if name.has_prefix(".") || name.contains("%") || name.contains("\\") {
    valid = false
  }
  if !valid {
    return None
  }
  let sub = if separator < 0 { "." } else { "." + id[separator:].to_owned() }
  Some((name, sub))
}

///|
/// Absent conditions allow a later condition. An explicit null blocks that
/// lookup, but an array may select a later valid alternative.
#derive(Eq, Debug)
priv enum PackageTarget {
  Absent
  Blocked
  Invalid
  BadConfig
  Match(String)
}

///|
fn index_key(key : String) -> Bool {
  if key == "" || key.length() > 10 || (key.length() > 1 && key.has_prefix("0")) {
    return false
  }
  for ch in key {
    if ch < '0' || ch > '9' {
      return false
    }
  }
  key.length() < 10 || key < "4294967295"
}

///|
extern "js" fn decode_package_path(path : String) -> String =
  #| path => {
  #|   if (/%(?:2f|5c)/i.test(path)) {
  #|     throw Object.assign(new TypeError("Encoded separator in package path"), {code:"ERR_INVALID_MODULE_SPECIFIER"});
  #|   }
  #|   return decodeURIComponent(path);
  #| }

///|
fn forbidden_segment(path : String) -> Bool {
  for segment in path.replace_all(old="\\", new="/").split("/") {
    let part = segment.to_owned()
    let part = if part.contains("%") { decode_package_path(part) } else { part }
    if part == "." || part == ".." || part.to_lower() == "node_modules" {
      return true
    }
  }
  false
}

///|
fn select_conditions(
  value : Json,
  esm : Bool,
  conditions : Map[String, Bool],
  internal : Bool,
) -> PackageTarget {
  match value {
    String(s) =>
      if s.has_prefix("./") {
        if forbidden_segment(s[2:].to_owned()) {
          Invalid
        } else {
          Match(s)
        }
      } else if internal &&
        s != "" &&
        !s.has_prefix("../") &&
        !s.has_prefix("/") &&
        !s.contains(":") {
        Match(s)
      } else {
        Invalid
      }
    Null => Blocked
    Object(map) => {
      for key, _ in map {
        if index_key(key) {
          return BadConfig
        }
      }
      for key, item in map {
        let implicit = key == (if esm { "import" } else { "require" })
        if key == "default" || conditions.get(key).unwrap_or(implicit) {
          match select_conditions(item, esm, conditions, internal) {
            Absent => continue
            target => return target
          }
        }
      }
      Absent
    }
    Array(items) => {
      let mut last = if items.is_empty() { Blocked } else { Absent }
      for item in items {
        match select_conditions(item, esm, conditions, internal) {
          Absent => continue
          Blocked => last = Blocked
          Invalid => last = Invalid
          target => return target
        }
      }
      last
    }
    _ => Invalid
  }
}

///|
fn find_target(
  value : Json,
  sub : String,
  esm : Bool,
  conditions : Map[String, Bool],
) -> PackageTarget {
  let internal = sub.has_prefix("#")
  if value is Object(fields) {
    let mut subpaths = internal
    let mut conditional = false
    for key, _ in fields {
      if key.has_prefix(".") {
        subpaths = true
      } else {
        conditional = true
      }
    }
    if !internal && subpaths && conditional {
      return BadConfig
    }
    if subpaths {
      if !sub.contains("*") &&
        !sub.has_suffix("/") &&
        fields.get(sub) is Some(exact) {
        return select_conditions(exact, esm, conditions, internal)
      }
      let mut best = -1
      let mut best_len = 0
      let mut matched = None
      for key, item in fields {
        if key.split_once("*") is Some((head, tail)) &&
          !tail.contains("*") &&
          sub.has_prefix(head) &&
          sub.has_suffix(tail) &&
          head.length() + tail.length() < sub.length() &&
          (
            head.length() > best ||
            (head.length() == best && key.length() > best_len)
          ) {
          best = head.length()
          best_len = key.length()
          matched = Some(
            (item, sub[head.length():sub.length() - tail.length()].to_owned()),
          )
        }
      }
      guard matched is Some((item, middle)) else { return Absent }
      match select_conditions(item, esm, conditions, internal) {
        Match(target) => {
          if forbidden_segment(middle) {
            ignore(
              loader_error(
                "ERR_INVALID_MODULE_SPECIFIER",
                "Invalid package subpath '" + sub + "'",
              ),
            )
          }
          return Match(target.replace_all(old="*", new=middle))
        }
        target => return target
      }
    }
  }
  if sub == "." {
    select_conditions(value, esm, conditions, internal)
  } else {
    Absent
  }
}

///|
fn Resolver::missing(id : String, parent : String, esm : Bool) -> String {
  if esm {
    loader_error(
      "ERR_MODULE_NOT_FOUND",
      "Cannot find module '" + id + "' imported from " + parent,
    )
  } else {
    loader_error("MODULE_NOT_FOUND", "Cannot find module '" + id + "'")
  }
}

///|
fn Resolver::exact(
  self : Resolver,
  path : String,
  parent : String,
  esm : Bool,
  meta : Bool,
) -> String {
  match (self.kind)(path) {
    1 => (self.real)(path)
    _ if meta => path
    2 if esm =>
      loader_error(
        "ERR_UNSUPPORTED_DIR_IMPORT",
        "Directory import '" + path + "' is not supported",
      )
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
  depth : Int32,
  meta : Bool,
) -> String {
  let internal = sub.has_prefix("#")
  let target = match find_target(mapping, sub, esm, self.conditions) {
    Match(target) => target
    Invalid =>
      return loader_error(
        "ERR_INVALID_PACKAGE_TARGET",
        "Invalid package target for '" + sub + "'",
      )
    BadConfig =>
      return loader_error(
        "ERR_INVALID_PACKAGE_CONFIG",
        "Invalid package config " + root,
      )
    Blocked | Absent =>
      return if internal {
        loader_error(
          "ERR_PACKAGE_IMPORT_NOT_DEFINED",
          "Package import '" + sub + "' is not defined in " + root,
        )
      } else {
        loader_error(
          "ERR_PACKAGE_PATH_NOT_EXPORTED",
          "Package subpath '" + sub + "' is not exported from " + root,
        )
      }
  }
  if internal && !target.has_prefix("./") {
    return self.resolve(
      target,
      below(root, "package.json"),
      esm,
      depth + 1,
      meta,
    )
  }
  let file = if target.contains("%") {
    decode_package_path(target)
  } else {
    target
  }
  self.exact(absolute(root, file), parent, esm, meta)
}

///|
fn Resolver::try_node_modules(
  self : Resolver,
  modules : String,
  id : String,
  name : String,
  sub : String,
  parent : String,
  esm : Bool,
  depth : Int32,
  meta : Bool,
) -> String? {
  let root = below(modules, name)
  if self.manifest(root) is Some(pkg) &&
    pkg.get("exports") is Some(exports_) &&
    usable_exports(exports_) {
    return Some(self.mapped(root, exports_, sub, parent, esm, depth, meta))
  }
  let path = below(modules, id)
  if esm {
    // A package directory that exists owns the lookup even when its main
    // entry or subpath is missing; Node does not continue to an outer
    // node_modules copy for ESM.
    if (self.kind)(root) != 2 {
      return None
    }
    if sub == "." {
      match self.as_directory(path) {
        Found(file) => return Some((self.real)(file))
        _ => return Some(Resolver::missing(id, parent, true))
      }
    }
    return Some(self.exact(path, parent, true, meta))
  }
  if self.file(path) is Some(file) {
    return Some((self.real)(file))
  }
  if (self.kind)(path) != 0 {
    match self.as_directory(path) {
      Found(file) => return Some((self.real)(file))
      InvalidMain(dest) => return Some(invalid_main(dest))
      Absent => ()
    }
  }
  None
}

///|
fn Resolver::resolve(
  self : Resolver,
  id : String,
  parent : String,
  esm : Bool,
  depth : Int32,
  meta : Bool,
  search_paths? : Array[String]? = None,
) -> String {
  if depth > 32 {
    return loader_error("ERR_INVALID_PACKAGE_TARGET", "Circular import map")
  }
  if id.has_prefix("node:") {
    return id
  }
  let base = directory(parent)
  if id.has_prefix("/") ||
    id.has_prefix("./") ||
    id.has_prefix("../") ||
    id == "." ||
    id == ".." {
    let path = absolute(base, id)
    let trailing = trailing_path(id)
    if esm {
      if trailing {
        if meta {
          return if path == "/" { "/" } else { path + "/" }
        }
        return loader_error(
          "ERR_UNSUPPORTED_DIR_IMPORT",
          "Directory import '" + path + "' is not supported",
        )
      }
      return self.exact(path, parent, true, meta)
    }
    if trailing {
      match self.as_directory(path) {
        Found(file) => return (self.real)(file)
        InvalidMain(dest) => return invalid_main(dest)
        Absent => return Resolver::missing(path, parent, false)
      }
    }
    if self.file(path) is Some(file) {
      return (self.real)(file)
    }
    match self.as_directory(path) {
      Found(file) => return (self.real)(file)
      InvalidMain(dest) => return invalid_main(dest)
      Absent => ()
    }
    return self.exact(path, parent, false, meta)
  }
  let scope_result = self.scope(base)
  if id.has_prefix("#") {
    let imports = match scope_result {
      Some((root, pkg)) =>
        match pkg.get("imports") {
          Some(mapping) if usable_exports(mapping) => Some((root, mapping))
          _ => None
        }
      None => None
    }
    match imports {
      Some((root, mapping)) => {
        if id == "#" || id.has_suffix("/") {
          return loader_error(
            "ERR_INVALID_MODULE_SPECIFIER",
            "Invalid module \"" +
            id +
            "\" is not a valid internal imports specifier name imported from " +
            parent,
          )
        }
        return self.mapped(root, mapping, id, parent, esm, depth, meta)
      }
      None => {
        if esm {
          if id == "#" || id.has_suffix("/") {
            return loader_error(
              "ERR_INVALID_MODULE_SPECIFIER",
              "Invalid module \"" +
              id +
              "\" is not a valid internal imports specifier name imported from " +
              parent,
            )
          }
          return loader_error(
            "ERR_PACKAGE_IMPORT_NOT_DEFINED",
            "Package import '" + id + "' is not defined",
          )
        }
      }
    }
  }
  let parts = if esm {
    esm_package_parts(id)
  } else {
    Some(package_parts(id))
  }
  guard parts is Some((name, sub)) else {
    return loader_error(
      "ERR_INVALID_MODULE_SPECIFIER",
      "Invalid module \"" +
      id +
      "\" is not a valid package name imported from " +
      parent,
    )
  }
  if scope_result is Some((root, pkg)) {
    if pkg.get("name") is Some(String(own)) &&
      own == name &&
      pkg.get("exports") is Some(exports_) &&
      usable_exports(exports_) {
      return self.mapped(root, exports_, sub, parent, esm, depth, meta)
    }
  }
  if search_paths is Some(dirs) {
    for modules in dirs {
      if self.try_node_modules(modules, id, name, sub, parent, esm, depth, meta) is Some(found) {
        return found
      }
    }
  } else {
    let mut dir = base
    while true {
      let modules = below(dir, "node_modules")
      if self.try_node_modules(modules, id, name, sub, parent, esm, depth, meta) is Some(found) {
        return found
      }
      if dir == "/" {
        break
      }
      dir = directory(dir)
    }
  }
  Resolver::missing(id, parent, esm)
}

///|
extern "js" fn publish_resolver(
  setup : ((String) -> Int32, (String) -> String, (String) -> String) -> Unit,
) -> Unit =
  #| (setup) => {
  #|   const H = globalThis.__nodeMbt.host;
  #|   setup(H.kind, H.readText, H.realpath);
  #| }

///|
extern "js" fn bind_resolver(
  resolve : (String, String, Bool, Bool) -> String,
  format : (String) -> String,
  condition : (String, Bool) -> Unit,
  scoped : (String, String, Bool, Bool, FixedArray[String]) -> String,
  with_paths : (String, String, Bool, Bool, FixedArray[String], Bool, FixedArray[String]) -> String,
  native_pkg : (String) -> String,
  set_override : ((String) -> String) -> Unit,
) -> Unit =
  #| (resolve, format, condition, scoped, withPaths, nativePkg, setOverride) => {
  #|   const R = globalThis.__nodeMbt;
  #|   R.resolve = (id, parent, esm, meta = false) => resolve(id, parent, esm, meta);
  #|   R.format = format;
  #|   R.condition = condition;
  #|   R.resolveScoped = scoped;
  #|   R.resolveWithPaths = (id, parent, esm, meta, conditions, paths) =>
  #|     withPaths(id, parent, esm, meta, conditions ?? [], conditions !== undefined, paths);
  #|   R.nativeReadPackage = nativePkg;
  #|   R.setPackageOverride = setOverride;
  #| }

///|
fn install_resolver() -> Unit {
  publish_resolver((kind, read, real) => {
    let conditions = { "node": true, "node-addons": true, "module-sync": true }
    let r : Resolver = { kind, read, real, packages: {}, conditions, override_pkg: _ => "", }
    bind_resolver(
      (id, parent, esm, meta) => r.resolve(id, parent, esm, 0, meta),
      file => r.format(file),
      (key, enabled) => {
        if enabled {
          conditions[key] = true
        } else {
          conditions.remove(key)
        }
      },
      (id, parent, esm, meta, names) => {
        let conditions = { "import": false, "require": false }
        for name in names {
          conditions[name] = true
        }
        let scoped = { ..r, conditions, }
        scoped.resolve(id, parent, esm, 0, meta)
      },
      (id, parent, esm, meta, names, has_conditions, paths) => {
        let active = if has_conditions {
          let map = { "import": false, "require": false }
          for name in names {
            map[name] = true
          }
          { ..r, conditions: map }
        } else {
          r
        }
        let search = Array::from_iter(paths.iter())
        active.resolve(id, parent, esm, 0, meta, search_paths=Some(search))
      },
      root => match r.native_manifest(root) {
        Some(fields) => Json::object(fields).stringify()
        None => ""
      },
      hook => r.override_pkg = hook,
    )
  })
}

///|
test "conditional exports preserve manifest order and match patterns by specificity" {
  let conditions = { "node": true, "development": true }
  let source =
    #|{".":{"development":"./debug.cjs","default":"./main.js"},"./*":"./all/*.js","./nested/*":"./lib/*.mjs"}
  let exports_ = @json.parse(source)
  assert_eq(find_target(exports_, ".", false, conditions), Match("./debug.cjs"))
  conditions.remove("development")
  assert_eq(find_target(exports_, ".", true, conditions), Match("./main.js"))
  assert_eq(
    find_target(exports_, "./nested/a", true, conditions),
    Match("./lib/a.mjs"),
  )
}

///|
test "exports alternatives and conditional failures are distinct" {
  let conditions = { "node": true }
  let choices = @json.parse(
    (
      #|["../sibling",null,{"browser":"./alternate.js"},"./ok.mjs"]
    ),
  )
  assert_eq(find_target(choices, ".", true, conditions), Match("./ok.mjs"))
  let mixed = @json.parse(
    (
      #|{".":"./ok.mjs","node":"./ambiguous.mjs"}
    ),
  )
  assert_eq(find_target(mixed, ".", false, conditions), BadConfig)
  let numeric = @json.parse(
    (
      #|{"99":"./ambiguous.mjs","default":"./ok.mjs"}
    ),
  )
  assert_eq(find_target(numeric, ".", false, conditions), BadConfig)
  for target in ["./%2e%2E/lib", "./dir/NODE_MODULES/p", "../other"] {
    assert_eq(
      find_target(@json.to_json(target), ".", true, conditions),
      Invalid,
    )
  }
}

///|
test "package resolution helpers follow Node manifest and path rules" {
  assert_false(usable_exports(@json.parse("5")))
  assert_false(usable_exports(@json.parse("true")))
  assert_false(usable_exports(@json.parse("null")))
  assert_true(usable_exports(@json.parse("\"./main.js\"")))
  assert_true(usable_exports(@json.parse("[\"./main.js\"]")))
  assert_true(usable_exports(@json.parse("{\".\":\"./main.js\"}")))
  for id in ["./file.js/", "./file.js/.", "./dir/.", ".", "..", "../"] {
    assert_true(trailing_path(id))
  }
  for id in ["./file.js", "./dir", "pkg/sub"] {
    assert_false(trailing_path(id))
  }
  assert_eq(esm_package_parts("pkg/sub"), Some(("pkg", "./sub")))
  assert_eq(esm_package_parts("@scope/pkg/x"), Some(("@scope/pkg", "./x")))
  assert_eq(esm_package_parts("@scope/"), Some(("@scope/", ".")))
  assert_eq(esm_package_parts("@scope"), None)
  assert_eq(esm_package_parts(".hidden"), None)
  assert_eq(esm_package_parts("pkg%2f/x"), None)
  assert_true(forbidden_segment("dir\\..\\outside"))
}
