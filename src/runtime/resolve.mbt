///|
/// This resolver sees both the host filesystem and browser virtual files
/// through the same three operations. Package metadata is per instance.
priv struct Resolver {
  kind : (String) -> Int32
  cjs_kind : (String) -> Int32
  extensions : () -> FixedArray[String]
  resolution_root : (String) -> String
  read : (String) -> String
  real : (String) -> String
  packages : Map[String, Map[String, Json]]
  conditions : Map[String, Bool]
  mut override_pkg : (String) -> String
  mut map_dependency : ((String, String, String) -> String)?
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
  #| (code, message) => {
  #|   const Ctor = code === 'ERR_INVALID_MODULE_SPECIFIER' ||
  #|     code === 'ERR_PACKAGE_IMPORT_NOT_DEFINED' ? TypeError : Error;
  #|   throw Object.assign(new Ctor(message), {code});
  #| }

///|
/// The loader converts the filesystem name to a file URL after crossing
/// the resolver boundary, retaining the query and fragment of the request.
extern "js" fn file_error(code : String, message : String, file : String) -> String =
  #| (code, message, file) => { throw Object.assign(new Error(message), {code, url: file}); }

///|
extern "js" fn cjs_package_error(
  message : String,
  path : String,
  request : String,
) -> String =
  #| (message, path, request) => {
  #|   const err = Object.assign(new Error(message), {code: 'MODULE_NOT_FOUND', path});
  #|   if (request) err.requestPath = request;
  #|   throw err;
  #| }

///|
extern "js" fn warn_main(manifest : String, main : String) -> Unit =
  #| (file, main) => globalThis.process?.emitWarning?.(
  #|   "Invalid 'main' field in '" + file + "' of '" + main +
  #|   "'. Please either fix that or report it to the module author",
  #|   "DeprecationWarning", "DEP0128")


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
  let root = (self.resolution_root)(start)
  while !dir.has_suffix("/node_modules") {
    if self.manifest(dir) is Some(fields) {
      return Some((dir, fields))
    }
    if dir == root || dir == "/" {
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
fn Resolver::with_extensions(
  self : Resolver,
  path : String,
  esm? : Bool = false,
) -> String? {
  let kind = if esm { self.kind } else { self.cjs_kind }
  // CommonJS extension keys are mutable and ordered. Legacy ESM main
  // lookup always uses Node's built-in list, independent of that table.
  let extensions : FixedArray[String] = if esm {
    [".js", ".json", ".node"]
  } else {
    (self.extensions)()
  }
  for ext in extensions {
    if kind(path + ext) == 1 {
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
/// A package target is a URL reference relative to package.json. Its query
/// and fragment identify the module but never name a filesystem entry.
fn target_parts(target : String) -> (String, String) {
  let mut cut = target.length()
  match target.find("?") {
    Some(index) if index < cut => cut = index
    _ => ()
  }
  match target.find("#") {
    Some(index) if index < cut => cut = index
    _ => ()
  }
  (target[:cut].to_owned(), target[cut:].to_owned())
}

///|
fn invalid_main(dest : String, root : String, request : String) -> String {
  cjs_package_error(
    "Cannot find module '" +
    dest +
    "'. Please verify that the package.json has a valid \"main\" entry",
    below(root, "package.json"),
    request,
  )
}

///|
priv enum DirectoryEntry {
  Found(String)
  Absent
  InvalidMain(String)
}

///|
fn Resolver::as_directory(
  self : Resolver,
  path : String,
  esm? : Bool = false,
) -> DirectoryEntry {
  let kind = if esm { self.kind } else { self.cjs_kind }
  if self.manifest(path) is Some(fields) &&
    fields.get("main") is Some(String(main)) &&
    main != "" {
    let dest = absolute(path, main)
    if kind(dest) == 1 {
      return Found(dest)
    }
    if self.with_extensions(dest, esm=esm) is Some(file) {
      return Found(file)
    }
    if self.with_extensions(below(dest, "index"), esm=esm) is Some(file) {
      return Found(file)
    }
    if self.with_extensions(below(path, "index"), esm=esm) is Some(file) {
      if !esm {
        warn_main(below(path, "package.json"), main)
      }
      return Found(file)
    }
    return InvalidMain(dest)
  }
  match self.with_extensions(below(path, "index"), esm=esm) {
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
  Invalid(String)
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
/// Package target segments are validated before URL parsing. Malformed or
/// non-segment percent escapes in a query are not decoded as path separators.
extern "js" fn decode_target_segment(segment : String) -> String =
  #| segment => {
  #|   if (!segment.includes("%")) return segment;
  #|   try { return decodeURIComponent(segment); } catch { return segment; }
  #| }

///|
fn forbidden_segment(path : String) -> Bool {
  for segment in path.replace_all(old="\\", new="/").split("/") {
    let part = segment.to_owned()
    let decoded = decode_target_segment(part)
    if part == "." ||
      part == ".." ||
      part.to_lower() == "node_modules" ||
      decoded == "." ||
      decoded == ".." ||
      decoded.to_lower() == "node_modules" {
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
          Invalid(s)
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
        Invalid(s)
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
          Invalid(target) => last = Invalid(target)
          target => return target
        }
      }
      last
    }
    _ => Invalid(value.stringify())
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
fn Resolver::missing(
  id : String,
  parent : String,
  esm : Bool,
  cjs_error? : Bool = false,
) -> String {
  if esm && !cjs_error {
    file_error(
      "ERR_MODULE_NOT_FOUND",
      "Cannot find module '" + id + "' imported from " + parent,
      id,
    )
  } else {
    loader_error("MODULE_NOT_FOUND", "Cannot find module '" + id + "'")
  }
}

///|
fn directory_import_error(path : String, parent : String) -> String {
  file_error(
    "ERR_UNSUPPORTED_DIR_IMPORT",
    "Directory import '" + path + "' is not supported resolving ES modules imported from " + parent,
    path,
  )
}

///|
fn Resolver::exact(
  self : Resolver,
  path : String,
  parent : String,
  esm : Bool,
  meta : Bool,
  cjs_error? : Bool = false,
) -> String {
  match (self.kind)(path) {
    1 => (self.real)(path)
    _ if meta => path
    2 if esm && !cjs_error =>
      directory_import_error(path, parent)
    _ => Resolver::missing(path, parent, esm, cjs_error=cjs_error)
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
  cjs_error? : Bool = false,
  condition_esm? : Bool? = None,
  dependency? : Bool = false,
) -> String {
  let internal = sub.has_prefix("#")
  let manifest = below(root, "package.json")
  let origin = if esm || internal || !dependency { " imported from " + parent } else { "" }
  let conditions_esm = condition_esm.unwrap_or(esm)
  let target = match find_target(mapping, sub, conditions_esm, self.conditions) {
    Match(target) => target
    Invalid(target) => {
      let field = if internal { "imports" } else { "exports" }
      let detail = if sub == "." {
        "Invalid \"exports\" main target \"" + target + "\" defined in the package config "
      } else {
        "Invalid \"" + field + "\" target \"" + target + "\" defined for '" + sub + "' in the package config "
      }
      let reason = if !internal && !target.has_prefix("./") {
        "; targets must start with \"./\""
      } else {
        ""
      }
      return loader_error(
        "ERR_INVALID_PACKAGE_TARGET",
        detail + manifest + origin + reason,
      )
    }
    BadConfig =>
      return loader_error(
        "ERR_INVALID_PACKAGE_CONFIG",
        "Invalid package config " + root,
      )
    Blocked | Absent =>
      return if internal {
        loader_error(
          "ERR_PACKAGE_IMPORT_NOT_DEFINED",
          "Package import specifier \"" + sub + "\" is not defined in package " + manifest + origin,
        )
      } else {
        loader_error(
          "ERR_PACKAGE_PATH_NOT_EXPORTED",
          (if sub == "." {
            "No \"exports\" main defined in "
          } else {
            "Package subpath '" + sub + "' is not defined by \"exports\" in "
          }) + manifest + origin,
        )
      }
  }
  if internal && !target.has_prefix("./") {
    if target.has_prefix("#") {
      // Node does not recursively apply "imports" to a "#..." target; its
      // package lookup for such a name fails instead of aliasing.
      return Resolver::missing(
        target,
        below(root, "package.json"),
        esm,
        cjs_error=cjs_error,
      )
    }
    // External "imports" targets use ESM-style path resolution even from
    // CommonJS, but condition selection still follows the caller: CJS
    // require() must select "require" while import selects "import".
    return self.resolve(
      target,
      below(root, "package.json"),
      true,
      depth + 1,
      meta,
      cjs_error=!esm || cjs_error,
      condition_esm=Some(conditions_esm),
    )
  }
  let (path, suffix) = target_parts(target)
  let file = if path.contains("%") {
    decode_package_path(path)
  } else {
    path
  }
  let target_file = absolute(root, file)
  if (!esm || cjs_error) && !meta && (self.kind)(target_file) != 1 {
    return cjs_package_error(
      "Cannot find module '" + target_file + "'",
      if internal { manifest } else { root },
      "",
    )
  }
  let resolved = self.exact(
    target_file,
    parent,
    esm,
    meta,
    cjs_error=cjs_error,
  )
  if esm && !cjs_error && !suffix.is_empty() {
    // NUL cannot occur in a filesystem path. The JS loader splits it back
    // into the file path and the URL suffix before constructing the URL.
    resolved + "\u0000" + suffix
  } else {
    resolved
  }
}

///|
extern "js" fn warn_esm_entry(
  root : String, file : String, main : String, parent : String,
) -> Unit =
  #| (root, file, main, parent) => {
  #|   const prefix = root.endsWith('/') ? root : root + '/';
  #|   const entry = file.slice(prefix.length);
  #|   const message = main
  #|     ? 'Package ' + prefix + ' has a "main" field set to "' + main +
  #|       '", excluding the full filename and extension to the resolved file at "' +
  #|       entry + '", imported from ' + parent +
  #|       '.\n Automatic extension resolution of the "main" field is deprecated for ES modules.'
  #|     : 'No "main" or "exports" field defined in the package.json for ' + prefix +
  #|       ' resolving the main entry point "' + entry + '", imported from ' + parent +
  #|       '.\nDefault "index" lookups for the main are deprecated for ES modules.';
  #|   globalThis.process?.emitWarning?.(message, "DeprecationWarning", "DEP0151");
  #| }

///|
fn Resolver::try_package(
  self : Resolver,
  root : String,
  id : String,
  sub : String,
  parent : String,
  esm : Bool,
  depth : Int32,
  meta : Bool,
  cjs_error? : Bool = false,
  condition_esm? : Bool? = None,
) -> String? {
  if self.manifest(root) is Some(pkg) &&
    pkg.get("exports") is Some(exports_) &&
    usable_exports(exports_) {
    return Some(
      self.mapped(
        root,
        exports_,
        sub,
        parent,
        esm,
        depth,
        meta,
        cjs_error=cjs_error,
        condition_esm=condition_esm,
        dependency=self.map_dependency is None,
      ),
    )
  }
  if esm {
    // A package directory that exists owns the lookup even when its main
    // entry or subpath is missing; Node does not continue to an outer
    // node_modules copy for ESM.
    if self.map_dependency is None && (self.kind)(root) != 2 {
      return None
    }
    // Derive any URL suffix from the package-relative subpath, never from the
    // absolute filesystem prefix (which may itself contain '?' or '#').
    let (sub_path, suffix) = target_parts(sub)
    let lookup_path = if sub_path == "." {
      root
    } else {
      below(root, sub_path[2:].to_owned())
    }
    if sub == "." {
      let entry = if self.map_dependency is Some(_) && (self.kind)(lookup_path) != 2 {
        DirectoryEntry::Absent
      } else {
        self.as_directory(lookup_path, esm=true)
      }
      let missing = match entry {
        Found(file) => {
          if self.format(file) == "module" {
            let main = if self.manifest(lookup_path) is Some(pkg) &&
              pkg.get("main") is Some(String(entry)) {
              entry
            } else {
              ""
            }
            if main == "" || absolute(lookup_path, main) != file {
              warn_esm_entry(lookup_path, file, main, parent)
            }
          }
          return Some((self.real)(file))
        }
        InvalidMain(dest) => dest
        Absent => below(lookup_path, "index.js")
      }
      if cjs_error {
        return Some(Resolver::missing(id, parent, true, cjs_error=true))
      }
      return Some(
        loader_error(
          "ERR_MODULE_NOT_FOUND",
          "Cannot find package '" + missing + "' imported from " + parent,
        ),
      )
    }
    let resolved = self.exact(lookup_path, parent, true, meta, cjs_error=cjs_error)
    return Some(if !cjs_error && !suffix.is_empty() && !resolved.has_prefix("node:") {
      resolved + "\u0000" + suffix
    } else {
      resolved
    })
  }
  let path = if sub == "." {
    root
  } else if self.map_dependency is Some(_) {
    absolute(root, sub)
  } else {
    below(root, sub[2:].to_owned())
  }
  let trailing = self.map_dependency is Some(_) && trailing_path(sub)
  match self.cjs_entry(path, trailing) {
    Found(file) => Some((self.real)(file))
    InvalidMain(dest) => Some(invalid_main(dest, path, id))
    Absent => None
  }
}

///|
/// Keep the first stat result for the directory fallback. Stateful
/// providers and Module._stat must see a single probe of the base name.
fn Resolver::cjs_entry(
  self : Resolver,
  path : String,
  trailing : Bool,
) -> DirectoryEntry {
  let kind = (self.cjs_kind)(path)
  if !trailing {
    if kind == 1 {
      return Found(path)
    }
    if self.with_extensions(path) is Some(file) {
      return Found(file)
    }
  }
  if kind == 2 {
    self.as_directory(path)
  } else {
    Absent
  }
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
  cjs_error? : Bool = false,
  condition_esm? : Bool? = None,
) -> String {
  if depth > 32 {
    return loader_error("ERR_INVALID_PACKAGE_TARGET", "Circular import map")
  }
  if id.has_prefix("node:") {
    return id
  }
  let conditions_esm = condition_esm.unwrap_or(esm)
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
        return directory_import_error(if path == "/" { path } else { path + "/" }, parent)
      }
      return self.exact(path, parent, true, meta, cjs_error=cjs_error)
    }
    match self.cjs_entry(path, trailing) {
      Found(file) => return (self.real)(file)
      InvalidMain(dest) => return invalid_main(dest, path, id)
      Absent => ()
    }
    // CJS retains the original request in a failure, whereas the ESM
    // error above identifies the normalized path.
    return if meta && !trailing { path } else { Resolver::missing(id, parent, false) }
  }
  // Package maps replace bare-package search, including package self
  // resolution. Relative paths and the local "imports" table stay local.
  // An external target of "imports" re-enters this branch with its original
  // condition set, even when the caller was CommonJS.
  if !id.has_prefix("#") && self.map_dependency is Some(locate) {
    let (name, sub) = package_parts(id)
    let root = locate(id, name, parent)
    if root.is_empty() {
      if esm && !cjs_error {
        return loader_error(
          "ERR_MODULE_NOT_FOUND",
          "Cannot find package '" + id + "' imported from " + parent,
        )
      }
      return Resolver::missing(id, parent, esm, cjs_error=cjs_error)
    }
    match self.try_package(
      root,
      id,
      sub,
      parent,
      esm,
      depth,
      meta,
      cjs_error=cjs_error,
      condition_esm=Some(conditions_esm),
    ) {
      Some(file) => return file
      // An unsuccessful mapped CJS directory lookup exposes the falsy
      // _findPath result instead of resuming normal node_modules search.
      None => return ""
    }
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
        return self.mapped(
          root,
          mapping,
          id,
          parent,
          esm,
          depth,
          meta,
          cjs_error=cjs_error,
          condition_esm=Some(conditions_esm),
        )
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
      return self.mapped(
        root,
        exports_,
        sub,
        parent,
        esm,
        depth,
        meta,
        cjs_error=cjs_error,
        condition_esm=Some(conditions_esm),
      )
    }
  }
  if search_paths is Some(dirs) {
    for modules in dirs {
      if self.try_package(
        below(modules, name),
        id,
        sub,
        parent,
        esm,
        depth,
        meta,
        cjs_error=cjs_error,
        condition_esm=Some(conditions_esm),
      ) is Some(found) {
        return found
      }
    }
  } else {
    let mut dir = base
    let root = (self.resolution_root)(base)
    while true {
      let modules = below(dir, "node_modules")
      if self.try_package(
        below(modules, name),
        id,
        sub,
        parent,
        esm,
        depth,
        meta,
        cjs_error=cjs_error,
        condition_esm=Some(conditions_esm),
      ) is Some(found) {
        return found
      }
      if dir == root || dir == "/" {
        break
      }
      dir = directory(dir)
    }
  }
  if esm && !cjs_error {
    return loader_error(
      "ERR_MODULE_NOT_FOUND",
      "Cannot find package '" + name + "' imported from " + parent,
    )
  }
  Resolver::missing(id, parent, esm, cjs_error=cjs_error)
}

///|
extern "js" fn publish_resolver(
  setup : (
    (String) -> Int32,
    (String) -> String,
    (String) -> String,
    (String) -> Int32,
    () -> FixedArray[String],
    (String) -> String,
  ) -> Unit,
) -> Unit =
  #| (setup) => {
  #|   const R = globalThis.__nodeMbt;
  #|   const H = R.host;
  #|   const kind = file => R.moduleKind ? R.moduleKind(file) : H.kind(file);
  #|   setup(kind, file => R.readPackageText(file),
  #|         file => R.moduleRealpath ? R.moduleRealpath(file) : H.realpath(file),
  #|         file => R.cjsKind ? R.cjsKind(file) : kind(file),
  #|         () => R.extensionNames?.() ?? [".js", ".json", ".node"],
  #|         file => R.resolutionRoot?.(file) ?? "/");
  #| }

///|
// Keep this a property of the individual lookup. A main module may use
// a different path policy from its dependencies, even during a nested load.
fn Resolver::with_symlinks(self : Resolver, preserve : Bool) -> Resolver {
  if preserve {
    { ..self, real: file => file }
  } else {
    self
  }
}

///|
extern "js" fn bind_resolver(
  resolve : (String, String, Bool, Bool, Bool) -> String,
  format : (String) -> String,
  condition : (String, Bool) -> Unit,
  scoped : (String, String, Bool, Bool, FixedArray[String], Bool) -> String,
  with_paths : (String, String, Bool, Bool, FixedArray[String], Bool, FixedArray[String], Bool) -> String,
  native_pkg : (String, Bool) -> String,
  set_override : ((String) -> String) -> Unit,
  clear_packages : (String) -> Unit,
  set_dependency_map : ((String, String, String) -> String) -> Unit,
  hint : (String, String, Bool) -> String,
) -> Unit =
  #| (resolve, format, condition, scoped, withPaths, nativePkg, setOverride, clearPackages, setDependencyMap, hint) => {
  #|   const R = globalThis.__nodeMbt;
  #|   const keep = main => main ? R.preserveSymlinksMain : R.preserveSymlinks;
  #|   R.resolve = (id, parent, esm, meta = false, main = false) =>
  #|     resolve(id, parent, esm, meta, keep(main));
  #|   R.format = format;
  #|   R.condition = condition;
  #|   R.resolveScoped = (id, parent, esm, meta, conditions, main) =>
  #|     scoped(id, parent, esm, meta, conditions, keep(main));
  #|   R.resolveWithPaths = (id, parent, esm, meta, conditions, paths, main) =>
  #|     withPaths(id, parent, esm, meta, conditions ?? [], conditions !== undefined, paths, keep(main));
  #|   R.nativeReadPackage = (root, fresh = false) => nativePkg(root, fresh);
  #|   R.setPackageOverride = setOverride;
  #|   R.clearPackageCache = clearPackages;
  #|   R.setDependencyMap = setDependencyMap;
  #|   R.commonJSHint = (id, parent) => hint(id, parent, keep(false));
  #| }

///|
fn install_resolver() -> Unit {
  publish_resolver((kind, read, real, cjs_kind, extensions, resolution_root) => {
    let conditions = { "node": true, "node-addons": true, "module-sync": true }
    let r : Resolver = {
      kind, cjs_kind, extensions, resolution_root, read, real, packages: {}, conditions,
      map_dependency: None,
      override_pkg: _ => "",
    }
    bind_resolver(
      (id, parent, esm, meta, preserve) =>
        r.with_symlinks(preserve).resolve(id, parent, esm, 0, meta),
      file => r.format(file),
      (key, enabled) => {
        if enabled {
          conditions[key] = true
        } else {
          conditions.remove(key)
        }
      },
      (id, parent, esm, meta, names, preserve) => {
        let conditions = { "import": false, "require": false }
        for name in names {
          conditions[name] = true
        }
        let scoped = { ..r, conditions, }
        scoped.with_symlinks(preserve).resolve(id, parent, esm, 0, meta)
      },
      (id, parent, esm, meta, names, has_conditions, paths, preserve) => {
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
        active.with_symlinks(preserve).resolve(
          id, parent, esm, 0, meta, search_paths=Some(search),
        )
      },
      (root, fresh) => {
        let reader = if fresh { { ..r, packages: {} } } else { r }
        match reader.native_manifest(root) {
          Some(fields) => Json::object(fields).stringify()
          None => ""
        }
      },
      hook => r.override_pkg = hook,
      root => {
        let prefix = root + "/"
        let keys : Array[String] = r.packages.keys().collect()
        for key in keys {
          if key == root || key.has_prefix(prefix) {
            r.packages.remove(key)
          }
        }
      },
      locate => r.map_dependency = Some(locate),
      (id, parent, preserve) => {
        // Diagnostic lookup uses a temporary module with no filename,
        // so a map attached to the actual importer is not consulted.
        let normal = { ..r, map_dependency: None }
        normal.with_symlinks(preserve).resolve(id, parent, false, 0, false)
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
      Invalid(target),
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
  assert_true(forbidden_segment("%2e%2e/outside.js"))
  assert_true(forbidden_segment("lib/NODE_MODULES/x.js"))
  assert_false(forbidden_segment("index.js?x=..%2F.."))
  assert_false(forbidden_segment("name%23part.js?x"))
}

///|
test "package targets separate URL suffixes from filesystem paths" {
  assert_eq(target_parts("./index.js?x"), ("./index.js", "?x"))
  assert_eq(target_parts("./index.js#frag"), ("./index.js", "#frag"))
  assert_eq(target_parts("./index.js?x#frag"), ("./index.js", "?x#frag"))
  assert_eq(target_parts("./index.js#frag?x"), ("./index.js", "#frag?x"))
  assert_eq(target_parts("./index.js?"), ("./index.js", "?"))
  assert_eq(target_parts("./index.js#"), ("./index.js", "#"))
  assert_eq(target_parts("./index.js"), ("./index.js", ""))
  assert_eq(target_parts("./name%23part.js?x"), ("./name%23part.js", "?x"))
  assert_eq(target_parts("./name%3Fpart.js#y"), ("./name%3Fpart.js", "#y"))
}

///|
test "mapped targets keep suffixes for ESM identity and strip them for CJS" {
  let files : Map[String, String] = {
    "/pkg/package.json": "{}",
    "/pkg/index.js": "",
    "/pkg/name#part.js": "",
    "/pkg/name?part.js": "",
  }
  let kind = (path : String) => {
    if files.contains(path) {
      1
    } else if path == "/pkg" {
      2
    } else {
      0
    }
  }
  let resolver : Resolver = {
    kind,
    read: path => files.get(path).unwrap_or(""),
    real: path => path,
    cjs_kind: kind,
    extensions: () => [".js", ".json", ".node"],
    resolution_root: _ => "/",
    packages: {},
    conditions: { "node": true },
    map_dependency: None,
    override_pkg: _ => "",
  }
  let mapping = @json.parse(
    (
      #|{"./q":"./index.js?x","./f":"./index.js#frag","./b":"./index.js?x#y","./p":"./index.js","./h":"./name%23part.js?x","./m":"./name%3Fpart.js#y"}
    ),
  )
  let parent = "/pkg/main.mjs"
  assert_eq(resolver.mapped("/pkg", mapping, "./q", parent, true, 0, false), "/pkg/index.js\u0000?x")
  assert_eq(resolver.mapped("/pkg", mapping, "./f", parent, true, 0, false), "/pkg/index.js\u0000#frag")
  assert_eq(resolver.mapped("/pkg", mapping, "./b", parent, true, 0, false), "/pkg/index.js\u0000?x#y")
  assert_eq(resolver.mapped("/pkg", mapping, "./p", parent, true, 0, false), "/pkg/index.js")
  assert_eq(resolver.mapped("/pkg", mapping, "./q", parent, true, 0, true), "/pkg/index.js\u0000?x")
  assert_eq(resolver.mapped("/pkg", mapping, "./q", parent, false, 0, false), "/pkg/index.js")
  assert_eq(resolver.mapped("/pkg", mapping, "./h", parent, true, 0, false), "/pkg/name#part.js\u0000?x")
  assert_eq(resolver.mapped("/pkg", mapping, "./m", parent, true, 0, false), "/pkg/name?part.js\u0000#y")
  assert_eq(resolver.mapped("/pkg", mapping, "./m", parent, false, 0, false), "/pkg/name?part.js")
}

///|
extern "js" fn resolver_test_error_code(f : () -> String) -> String =
  #| f => {
  #|   try { return f(); } catch (e) { return "!" + (e.code || e.name); }
  #| }

///|
test "imports external targets use ESM resolution and aliases do not recurse" {
  let files : Map[String, String] = {
    "/host/package.json": "{\"name\":\"host\"}",
    "/host/local.cjs": "",
    "/host/real.cjs": "",
    "/host/node_modules/ext/package.json": "{\"name\":\"ext\",\"main\":\"index.js\"}",
    "/host/node_modules/ext/index.js": "",
    "/host/node_modules/ext/sub.js": "",
    "/host/node_modules/@scope/pkg/package.json": "{\"name\":\"@scope/pkg\"}",
    "/host/node_modules/@scope/pkg/deep/item.js": "",
    "/host/node_modules/ex2/package.json": "{\"name\":\"ex2\",\"exports\":{\"./sub\":\"./lib/sub.js?q\"}}",
    "/host/node_modules/ex2/lib/sub.js": "",
  }
  let dirs = [
    "/host", "/host/node_modules", "/host/node_modules/ext",
    "/host/node_modules/@scope", "/host/node_modules/@scope/pkg",
    "/host/node_modules/ex2", "/host/node_modules/ex2/lib",
  ]
  let kind = (path : String) => {
    if files.contains(path) {
      1
    } else if dirs.contains(path) {
      2
    } else {
      0
    }
  }
  let resolver : Resolver = {
    kind,
    read: path => files.get(path).unwrap_or(""),
    real: path => path,
    cjs_kind: kind,
    extensions: () => [".js", ".json", ".node"],
    resolution_root: _ => "/",
    packages: {},
    conditions: { "node": true },
    map_dependency: None,
    override_pkg: _ => "",
  }
  let imports = @json.parse(
    (
      #|{"#ext":"ext","#extSub":"ext/sub","#extSubExt":"ext/sub.js","#scoped":"@scope/pkg/deep/item","#alias":"#real","#real":"./real.cjs","#loopA":"#loopB","#loopB":"#loopA","#local":"./local.cjs?q","#ex2":"ex2/sub"}
    ),
  )
  let parent = "/host/main.mjs"
  assert_eq(resolver.mapped("/host", imports, "#ext", parent, false, 0, false), "/host/node_modules/ext/index.js")
  assert_eq(resolver.mapped("/host", imports, "#extSubExt", parent, false, 0, false), "/host/node_modules/ext/sub.js")
  assert_eq(resolver.mapped("/host", imports, "#local", parent, false, 0, false), "/host/local.cjs")
  assert_eq(resolver.mapped("/host", imports, "#local", parent, true, 0, false), "/host/local.cjs\u0000?q")
  for id in ["#extSub", "#scoped", "#alias", "#loopA"] {
    assert_eq(resolver_test_error_code(() => resolver.mapped("/host", imports, id, parent, false, 0, false)), "!MODULE_NOT_FOUND")
    assert_eq(resolver_test_error_code(() => resolver.mapped("/host", imports, id, parent, true, 0, false)), "!ERR_MODULE_NOT_FOUND")
  }
  assert_eq(resolver.mapped("/host", imports, "#extSubExt", parent, true, 0, false), "/host/node_modules/ext/sub.js")
  assert_eq(resolver.mapped("/host", imports, "#ex2", parent, false, 0, false), "/host/node_modules/ex2/lib/sub.js")
  assert_eq(resolver.mapped("/host", imports, "#ex2", parent, true, 0, false), "/host/node_modules/ex2/lib/sub.js\u0000?q")
}

///|
test "link preservation applies to a single resolved name, including extension lookup" {
  let kind = (file : String) => if file == "/alias/app.js" { 1 } else { 0 }
  let resolver : Resolver = {
    kind,
    cjs_kind: kind,
    extensions: () => [".js"],
    resolution_root: _ => "/",
    read: _ => "",
    real: _ => "/actual/app.js",
    packages: {},
    conditions: {},
    map_dependency: None,
    override_pkg: _ => "",
  }
  let entry = resolver.with_symlinks(true)
  assert_eq(entry.resolve("./app", "/alias/start", false, 0, false), "/alias/app.js")
  assert_eq(entry.resolve("./app.js", "/alias/start", true, 0, false), "/alias/app.js")
  assert_eq(resolver.resolve("./app", "/alias/start", false, 0, false), "/actual/app.js")
}

///|
test "package maps redirect roots without relaxing exports or searching for missing dependencies" {
  let files : Map[String, String] = {
    "/app/package.json": "{\"imports\":{\"#entry\":\"@s/alias\"}}",
    "/app/node_modules/unlisted/index.js": "",
    "/pkg/package.json": "{\"exports\":{\".\":{\"import\":\"./mod.mjs\",\"require\":\"./mod.cjs\"},\"./item\":\"./item.js\"}}",
    "/pkg/mod.mjs": "",
    "/pkg/mod.cjs": "",
    "/pkg/item.js": "",
  }
  let kind = (path : String) => {
    if files.contains(path) {
      1
    } else if path == "/pkg" || path == "/app/node_modules/unlisted" {
      2
    } else {
      0
    }
  }
  let resolver : Resolver = {
    kind,
    cjs_kind: kind,
    real: path => path,
    read: path => files.get(path).unwrap_or(""),
    packages: {},
    conditions: { "node": true },
    resolution_root: _ => "/",
    extensions: () => [".js", ".json", ".node"],
    override_pkg: _ => "",
    map_dependency: Some((_, name, _) => if name == "@s/alias" { "/pkg" } else { "" }),
  }
  let lookup = (id, esm) => resolver_test_error_code(() =>
    resolver.resolve(id, "/app/main.js", esm, 0, false))
  assert_eq(lookup("@s/alias", true), "/pkg/mod.mjs")
  assert_eq(lookup("@s/alias/item", false), "/pkg/item.js")
  assert_eq(lookup("#entry", false), "/pkg/mod.cjs")
  assert_eq(lookup("#entry", true), "/pkg/mod.mjs")
  assert_eq(lookup("@s/alias/private", true), "!ERR_PACKAGE_PATH_NOT_EXPORTED")
  assert_eq(lookup("unlisted", true), "!ERR_MODULE_NOT_FOUND")
  assert_eq(lookup("unlisted", false), "!MODULE_NOT_FOUND")
  resolver.map_dependency = None
  assert_eq(lookup("unlisted", false), "/app/node_modules/unlisted/index.js")
}
