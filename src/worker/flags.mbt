///|
/// Return the length of the visible process.execArgv prefix. Only switches
/// with child-runtime effects go to the child CLI. In particular, an eval
/// option may be visible without evaluating the parent's script a second time.
fn worker_flags(
  flags : FixedArray[String],
  inherited : Bool,
  apply : (String) -> Unit,
  invalid : (String) -> Unit,
  heap : (String) -> Unit,
) -> Int32 {
  let mut i = 0
  let mut format = ""
  let mut rejection = None
  let mut trace_require = None
  let mut expose_internals = false
  while i < flags.length() {
    let flag = flags[i]
    if flag == "--" || flag == "-" || !flag.has_prefix("-") {
      break
    }
    i += 1
    let (raw, inline) = match flag.split_once("=") {
      Some((key, value)) => (key.to_owned(), Some(value.to_owned()))
      None => (flag, None)
    }
    let key = raw.replace_all(old="_", new="-")
    match key {
      "--expose-internals" => expose_internals = true
      "--no-expose-internals" => expose_internals = false
      "--trace-sync-io"
      | "--no-trace-sync-io"
      | "--trace-exit"
      | "--no-trace-exit"
      | "--trace-warnings"
      | "--no-trace-warnings"
      | "--trace-deprecation"
      | "--no-trace-deprecation"
      | "--throw-deprecation"
      | "--no-throw-deprecation"
      | "--warnings"
      | "--no-warnings"
      | "--deprecation"
      | "--no-deprecation"
      | "--pending-deprecation"
      | "--no-pending-deprecation"
      | "--addons"
      | "--no-addons"
      | "--global-search-paths"
      | "--no-global-search-paths"
      | "--preserve-symlinks"
      | "--no-preserve-symlinks"
      | "--preserve-symlinks-main"
      | "--no-preserve-symlinks-main"
      | "--strip-types"
      | "--no-strip-types"
      | "--experimental-strip-types"
      | "--no-experimental-strip-types"
      | "--experimental-strip-private-modules"
      | "--no-experimental-strip-private-modules"
      | "--require-module"
      | "--no-require-module"
      | "--extra-info-on-fatal-exception"
      | "--no-extra-info-on-fatal-exception"
      | "--experimental-print-required-tla"
      | "--no-experimental-print-required-tla"
      | "--experimental-require-module"
      | "--no-experimental-require-module"
      | "--experimental-stream-iter"
      | "--experimental-vfs"
      | "--no-experimental-vfs"
      | "--enable-source-maps"
      | "--no-enable-source-maps"
      | "--experimental-import-text"
      | "--no-experimental-import-text"
      | "--experimental-import-meta-resolve"
      | "--no-experimental-import-meta-resolve"
      | "--entry-url"
      | "--no-entry-url"
      | "--experimental-eventsource"
      | "--no-experimental-eventsource"
      | "--experimental-websocket"
      | "--no-experimental-websocket"
      | "--experimental-sqlite"
      | "--no-experimental-sqlite"
      | "--experimental-vm-modules"
      | "--no-experimental-vm-modules"
      | "--experimental-web-worker"
      | "--no-experimental-web-worker"
      | "--experimental-global-navigator"
      | "--no-experimental-global-navigator"
      | "--async-context-frame"
      | "--no-async-context-frame"
      | "--experimental-detect-module"
      | "--no-experimental-detect-module"
      | "--network-family-autoselection"
      | "--no-network-family-autoselection"
      | "--enable-network-family-autoselection"
      | "--webstorage"
      | "--no-webstorage" => apply(key)
      "--title" =>
        if !inherited {
          invalid(flag)
        } else if inline is None && i < flags.length() {
          i += 1
        }
      "--stack-trace-limit" =>
        if !inherited {
          invalid(flag)
        } else if inline is Some(value) {
          apply(key + "=" + value)
        } else if i < flags.length() {
          apply(key + "=" + flags[i])
          i += 1
        }
      "--no-trace-require-module" | "--no-experimental-package-map" =>
        invalid(
          key + " is an invalid negation because it is not a boolean option",
        )
      "--env-file"
      | "--env-file-if-exists"
      | "--vfs-load"
      | "--require"
      | "-r"
      | "--import"
      | "--experimental-loader"
      | "--loader"
      | "--conditions"
      | "--disable-warning"
      | "--redirect-warnings"
      | "--trace-require-module"
      | "--experimental-package-map"
      | "--unhandled-rejections"
      | "--dns-result-order"
      | "--network-family-autoselection-attempt-timeout"
      | "--localstorage-file"
      | "--node-mbt-compat"
      | "--node-mbt-compat-trace"
      | "-C"
      | "--input-type" => {
        let value = match inline {
          Some(value) if !value.is_empty() => value
          None if i < flags.length() && !flags[i].has_prefix("-") => {
            i += 1
            flags[i - 1]
          }
          _ => {
            invalid(flag + " requires an argument")
            return i
          }
        }
        // Env files belong to process startup. Workers validate the
        // argument and retain it in execArgv without reopening the file.
        if key == "--env-file" || key == "--env-file-if-exists" {
          continue
        }
        if key == "--input-type" {
          format = value
        } else if key == "--unhandled-rejections" {
          rejection = Some(value)
        } else if key == "--trace-require-module" {
          trace_require = Some(value)
        } else if inline is None {
          apply(key)
          apply(value)
        } else {
          apply(key + "=" + value)
        }
      }
      "--max-old-space-size" =>
        if !inherited {
          invalid(flag)
        } else if inline is Some(amount) {
          heap(amount)
        } else if i < flags.length() {
          heap(flags[i])
          i += 1
        }
      "--eval" | "-e" | "-pe" | "-ep" | "--print" | "-p" => {
        let optional = key == "--print" || key == "-p"
        if inline is None &&
          i < flags.length() &&
          (inherited || !flags[i].has_prefix("-")) {
          i += 1
        } else if !optional && (inline is None || inline is Some("")) {
          invalid(flag + " requires an argument")
        }
      }
      "--check" | "-c" | "--interactive" | "-i" => ()
      _ => if !inherited { invalid(flag) }
    }
  }
  if expose_internals {
    apply("--expose-internals")
  }
  match format {
    "" => ()
    "module" | "commonjs" | "module-typescript" | "commonjs-typescript" =>
      apply("--input-type=" + format)
    _ =>
      invalid(
        "--input-type must be \"module\",\"commonjs\", \"module-typescript\" or \"commonjs-typescript\"",
      )
  }
  if trace_require is Some(mode) {
    match mode {
      "all" | "no-node-modules" => apply("--trace-require-module=" + mode)
      _ => invalid("invalid value for --trace-require-module")
    }
  }
  if rejection is Some(mode) {
    apply("--unhandled-rejections=" + mode)
  }
  i
}
