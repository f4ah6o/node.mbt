///|
/// A negative end means that a CSI, SS3 or meta-prefixed key is incomplete.
/// Return offsets into the original chunk, avoiding a copy per input byte.
fn key_end(text : String, start : Int32) -> Int32 {
  let end = text.length()
  if start >= end {
    return -1
  }
  if text[start] != 27 {
    return following(text, start)
  }
  let mut i = start + 1
  if i < end && text[i] == 27 {
    i += 1
  }
  if i == end {
    return -1
  }
  if text[i] != 91 && text[i] != 79 {
    return following(text, i)
  }
  let csi = text[i] == 91
  i += 1
  if csi && i < end && text[i] == 91 {
    i += 1
  }
  let limit = i + (if csi { 3 } else { 1 })
  while i < end && i < limit && text[i] >= 48 && text[i] <= 57 {
    i += 1
  }
  if csi && i < end && text[i] == 59 {
    i += 1
    if i < end && text[i] >= 48 && text[i] <= 57 {
      i += 1
    }
  }
  if i == end {
    -1
  } else {
    following(text, i)
  }
}

///|
priv struct Key {
  name : String
  code : String
  flags : Int32
}

///|
/// xterm uses a one-based modifier number. rxvt can encode the modifier
/// directly in a lowercase final byte, a dollar sign or a caret.
fn extended_key(sequence : String, start : Int32) -> Key {
  let end = sequence.length() - 1
  let mut i = start + 1
  if i < end && sequence[start] == 91 && sequence[i] == 91 {
    i += 1
  }
  let prefix = sequence[start:i].to_owned()
  let mut parameter = 0
  let mut digits = 0
  let mut modifier = 0
  let mut separate = false
  while i < end {
    let unit = sequence[i].to_int()
    if unit == 59 {
      separate = true
    } else if unit >= 48 && unit <= 57 {
      if separate {
        modifier = modifier * 10 + (unit - 48)
      } else {
        digits += 1
        parameter = parameter * 10 + (unit - 48)
      }
    }
    i += 1
  }
  let suffix = sequence[end:].to_owned()
  let numbered = suffix == "~" || suffix == "$" || suffix == "^"
  let letter = (sequence[end] >= 65 && sequence[end] <= 90) ||
    (sequence[end] >= 97 && sequence[end] <= 122)
  // A multi-digit SGR or cursor parameter is not a key modifier.
  if !numbered && (digits > 1 || !letter) {
    return { name: "undefined", code: sequence[start:].to_owned(), flags: 0, }
  }
  if !numbered && !separate {
    modifier = parameter
  }
  let mut flags = if separate || (!numbered && digits > 0) {
    modifier - 1
  } else {
    0
  }
  if suffix == "$" || suffix == "Z" {
    flags = flags | 1
  } else if suffix == "^" {
    flags = flags | 4
  } else if sequence[end] >= 97 && sequence[end] <= 101 {
    flags = flags | (if prefix == "O" { 4 } else { 1 })
  }
  let code = prefix +
    (if numbered { parameter.to_string() } else { "" }) +
    suffix
  let name = if numbered {
    match parameter {
      1 | 7 => "home"
      2 => "insert"
      3 => "delete"
      4 | 8 => "end"
      5 => "pageup"
      6 => "pagedown"
      11 | 12 | 13 | 14 | 15 => "f" + (parameter - 10).to_string()
      17 | 18 | 19 | 20 | 21 => "f" + (parameter - 11).to_string()
      23 | 24 => "f" + (parameter - 12).to_string()
      200 => "paste-start"
      201 => "paste-end"
      _ => "undefined"
    }
  } else if prefix == "[[" && sequence[end] >= 65 && sequence[end] <= 69 {
    "f" + (sequence[end].to_int() - 64).to_string()
  } else {
    match suffix {
      "A" | "a" => "up"
      "B" | "b" => "down"
      "C" | "c" => "right"
      "D" | "d" => "left"
      "E" | "e" => "clear"
      "F" => "end"
      "H" => "home"
      "Z" => "tab"
      "P" | "Q" | "R" | "S" => "f" + (sequence[end].to_int() - 79).to_string()
      _ => "undefined"
    }
  }
  { name, code, flags, }
}

///|
fn decode_key(sequence : String) -> Key {
  let mut i = 0
  while i < 2 && i + 1 < sequence.length() && sequence[i] == 27 {
    i += 1
  }
  let unit = sequence[i].to_int()
  if i > 0 && (unit == 91 || unit == 79) && i + 1 < sequence.length() {
    return extended_key(sequence, i)
  }
  let mut flags = if sequence[0] == 27 { 2 } else { 0 }
  let name = match unit {
    8 | 127 => "backspace"
    9 => "tab"
    10 => "enter"
    13 => "return"
    27 => "escape"
    32 => "space"
    _ if unit <= 26 && i == 0 => {
      flags = flags | 4
      let controls = "\u0060abcdefghijklmnopqrstuvwxyz"
      controls[unit:unit + 1].to_owned()
    }
    _ if unit >= 65 && unit <= 90 => {
      flags = flags | 1
      sequence[i:].to_owned().to_lower()
    }
    _ if (unit >= 97 && unit <= 122) || (unit >= 48 && unit <= 57) =>
      sequence[i:].to_owned()
    _ => ""
  }
  { name, code: "", flags, }
}

///|
#external
priv type KeyEvent

///|
extern "js" fn key_event(
  sequence : String,
  name : String,
  code : String,
  flags : Int32,
) -> KeyEvent =
  #| (sequence, name, code, flags) => {
  #|   const key = {sequence, name:name || undefined, ctrl:!!(flags & 4),
  #|     meta:!!(flags & 10), shift:!!(flags & 1)};
  #|   if (code) key.code = code;
  #|   return key;
  #| }

///|
extern "js" fn bind_keys(
  end : (String, Int32) -> Int32,
  decode : (String) -> KeyEvent,
) -> Unit =
  #| (keyEnd,keyInfo) => Object.assign(globalThis.__nodeMbt.readlineCore,{keyEnd,keyInfo})

///|
fn install_keys() -> Unit {
  bind_keys(key_end, fn(sequence) {
    let key = decode_key(sequence)
    key_event(sequence, key.name, key.code, key.flags)
  })
}
