///|
/// Only options with child-runtime effects belong on its command line.
/// Preserve the parent entry's eval and print flags in process.execArgv
/// without evaluating the parent script again in every worker.
fn worker_flags(
  flags : FixedArray[String],
  inherited : Bool,
  apply : (String) -> Unit,
  invalid : (String) -> Unit,
  heap : (String) -> Unit,
) -> Unit {
  let mut i = 0
  while i < flags.length() {
    let flag = flags[i]
    i += 1
    if flag == "--" || !flag.has_prefix("-") {
      break
    }
    let (key, inline) = match flag.split_once("=") {
      Some((key, value)) => (key.to_owned(), Some(value.to_owned()))
      None => (flag, None)
    }
    match key {
      "--no-warnings"
      | "--no-deprecation"
      | "--no-addons"
      | "--webstorage"
      | "--no-webstorage" =>
        if inline is None {
          apply(flag)
        } else {
          invalid(flag)
        }
      "--require"
      | "-r"
      | "--import"
      | "--conditions"
      | "--localstorage-file"
      | "-C"
      | "--input-type" =>
        if inline is Some(_) {
          apply(flag)
        } else if i < flags.length() {
          apply(flag)
          apply(flags[i])
          i += 1
        } else {
          invalid(flag + " requires an argument")
        }
      "--max-old-space-size" | "--max_old_space_size" =>
        if !inherited {
          invalid(flag)
        } else if inline is Some(amount) {
          heap(amount)
        } else if i < flags.length() {
          heap(flags[i])
          i += 1
        }
      "--eval" | "-e" | "--print" | "-p" => {
        if !inherited {
          invalid(flag)
        }
        // The entry's source can start with "--" as well.
        if inline is None && i < flags.length() {
          i += 1
        }
      }
      _ => if !inherited { invalid(flag) }
    }
  }
}
