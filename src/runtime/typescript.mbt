///|
/// The source extension is resolved before SWC sees the text. An explicit
/// .cts or .mts wins over the package's type, while .ts inherits it.
fn typescript_format(file : String, scope : String) -> String {
  if file.has_suffix(".cts") {
    "commonjs-typescript"
  } else if file.has_suffix(".mts") {
    "module-typescript"
  } else if file.has_suffix(".ts") {
    match scope {
      "module" => "module-typescript"
      "commonjs" => "commonjs-typescript"
      _ => "typescript"
    }
  } else {
    ""
  }
}

///|
fn strip_allowed(file : String) -> Bool {
  !file.split("/").any(component => component == "node_modules")
}

///|
extern "js" fn expose_typescript(
  format : (String, String) -> String,
  allowed : (String) -> Bool,
  chain : (String, (String) -> Bool) -> Bool,
) -> Unit =
  #| (format, allowed, chain) => {globalThis.__nodeMbt.typeScript = {format, allowed, chain}}

///|
fn install_typescript() -> Unit {
  expose_typescript(typescript_format, strip_allowed, private_package_chain)
}

///|
test "typescript source mode respects extension, package scope and dependency boundaries" {
  assert_eq(typescript_format("/app.mts", "commonjs"), "module-typescript")
  assert_eq(typescript_format("/app.cts", "module"), "commonjs-typescript")
  assert_eq(typescript_format("/app.ts", "module"), "module-typescript")
  assert_eq(typescript_format("/app.ts", "auto"), "typescript")
  assert_eq(typescript_format("/app.tsx", "module"), "")
  assert_true(strip_allowed("/app/node_modules-other/main.ts"))
  assert_false(strip_allowed("/node_modules/@scope/pkg/index.ts"))
}

///|
/// Only the root manifest for each dependency can opt into private-module
/// stripping. A nested package.json inside a published package is not enough.
fn private_package_chain(
  file : String,
  check : (String) -> Bool,
) -> Bool {
  let parts = file.split("/").map(x => x.to_owned()).collect()
  let mut seen = false
  for i, part in parts {
    if part == "node_modules" {
      guard i + 1 < parts.length() else { return false }
      let end = i + (if parts[i + 1].has_prefix("@") { 3 } else { 2 })
      guard end < parts.length() && check(parts[:end].join("/")) else {
        return false
      }
      seen = true
    }
  }
  seen
}

///|
test "type stripping checks roots of scoped and bundled private dependencies" {
  let file = "/app/node_modules/@team/a/node_modules/b/src/index.ts"
  let root = "/app/node_modules/@team/a"
  assert_false(private_package_chain(file, path => path != root))
  assert_true(private_package_chain(file, path => {
    path == root || path == root + "/node_modules/b"
  }))
}
