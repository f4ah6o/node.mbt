///|
/// Report option-terminator and repeated short flags individually, preserving
/// the index into the original argv. Source is 0 for no argument, 1 when
/// consumed from the next entry, 2 when written inline.
fn scan_args(
  args : FixedArray[String],
  short_name : (String) -> String,
  option_type : (String) -> String,
  allow_negative : Bool,
  emit : (String, Int32, String, String, String, Int32, Bool) -> Unit,
) -> Unit {
  let mut terminated = false
  let mut cursor = 0
  while cursor < args.length() {
    let index = cursor
    let arg = args[cursor]
    cursor += 1
    if terminated || arg.length() < 2 || !arg.has_prefix("-") {
      emit("positional", index, "", "", arg, 1, false)
    } else if arg == "--" {
      terminated = true
      emit("option-terminator", index, "", "", "", 0, false)
    } else if arg.has_prefix("--") {
      let (raw, inline) = match arg.split_once("=") {
        Some((key, value)) if key.length() > 2 =>
          (key.to_owned(), Some(value.to_owned()))
        _ => (arg, None)
      }
      let key = raw[2:].to_owned()
      let negative = allow_negative &&
        key.has_prefix("no-") &&
        option_type(key) == "" &&
        option_type(key[3:].to_owned()) == "boolean"
      let name = if negative { key[3:].to_owned() } else { key }
      match inline {
        Some(value) => emit("option", index, name, raw, value, 2, negative)
        None if option_type(name) == "string" && cursor < args.length() => {
          emit("option", index, name, raw, args[cursor], 1, negative)
          cursor += 1
        }
        None => emit("option", index, name, raw, "", 0, negative)
      }
    } else {
      for offset = 1; offset < arg.length(); offset = offset + 1 {
        let c = arg[offset:offset + 1].to_owned()
        let name = short_name(c)
        let raw = "-" + c
        if option_type(name) == "string" {
          if offset + 1 < arg.length() {
            emit(
              "option",
              index,
              name,
              raw,
              arg[offset + 1:].to_owned(),
              2,
              false,
            )
            break
          }
          if cursor < args.length() {
            emit("option", index, name, raw, args[cursor], 1, false)
            cursor += 1
            break
          }
        }
        emit("option", index, name, raw, "", 0, false)
      }
    }
  }
}
