///|
/// Decoder state lives in StringDecoder. The line parser operates on complete
/// UTF-16 text and retains only an unfinished line and the time of a trailing CR.
priv struct Parser {
  pending : StringBuilder
  mut last_cr : Double?
}

///|
fn parser() -> Parser {
  { pending: StringBuilder(), last_cr: None, }
}

///|
fn Parser::finish(self : Parser) -> String {
  let result = self.pending.to_string()
  self.pending.reset()
  self.last_cr = None
  result
}

///|
fn Parser::feed(
  self : Parser,
  text : String,
  now : Double,
  delay : Double,
) -> FixedArray[String] {
  if text.is_empty() {
    return []
  }
  let lines = []
  let mut start = match self.last_cr {
    Some(time) if text[0] == 10 && now - time <= delay => 1
    _ => 0
  }
  self.last_cr = None
  let mut offset = start
  while offset < text.length() {
    let code = text[offset]
    if code == 13 || code == 10 || code == 0x2028 || code == 0x2029 {
      self.pending.write_view(text[start:offset])
      lines.push(self.finish())
      if code == 13 {
        if offset + 1 == text.length() {
          self.last_cr = Some(now)
        } else if text[offset + 1] == 10 {
          offset += 1
        }
      }
      start = offset + 1
    }
    offset += 1
  }
  self.pending.write_view(text[start:])
  FixedArray::makei(lines.length(), i => lines[i])
}

///|
/// The line editor indexes UTF-16 like JavaScript but never splits a surrogate
/// pair when moving left, deleting or backspacing.
fn previous(text : String, cursor : Int32) -> Int32 {
  if cursor <= 0 {
    return 0
  }
  let unit = text[cursor - 1]
  if cursor >= 2 &&
    unit >= 0xdc00 &&
    unit <= 0xdfff &&
    text[cursor - 2] >= 0xd800 &&
    text[cursor - 2] <= 0xdbff {
    cursor - 2
  } else {
    cursor - 1
  }
}

///|
fn following(text : String, cursor : Int32) -> Int32 {
  if cursor >= text.length() {
    return text.length()
  }
  let unit = text[cursor]
  if cursor + 1 < text.length() &&
    unit >= 0xd800 &&
    unit <= 0xdbff &&
    text[cursor + 1] >= 0xdc00 &&
    text[cursor + 1] <= 0xdfff {
    cursor + 2
  } else {
    cursor + 1
  }
}

///|
/// QuickJS supplies the same Unicode properties as guest regular expressions.
extern "js" fn unicode_width(code : Int32) -> Int32 =
  #| code => {
  #|   const text = String.fromCodePoint(code);
  #|   if (/\p{Emoji_Presentation}/u.test(text)) return 2;
  #|   return /[\p{Mn}\p{Me}\p{Cf}\p{Cc}]/u.test(text) ? 0 : 1;
  #| }

///|
fn position(text : String, columns : Int32, tabs : Int32) -> FixedArray[Int32] {
  let mut col = 0
  let mut row = 0
  for ch in text {
    let code = ch.to_int()
    if code == 10 {
      col = 0
      row += 1
      continue
    }
    let width = if code == 9 {
      tabs - col % tabs
    } else if code < 0x20 ||
      code == 0x7f ||
      (code >= 0x0300 && code <= 0x036f) ||
      (code >= 0xfe00 && code <= 0xfe0f) ||
      code == 0x200d {
      0
    } else if (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff01 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x20000 && code <= 0x3fffd) {
      2
    } else if code > 0x7f {
      unicode_width(code)
    } else {
      1
    }
    if columns > 0 && width == 2 && col + 1 == columns {
      col = 0
      row += 1
    }
    col += width
    if columns > 0 && col >= columns {
      row += col / columns
      col = col % columns
    }
  }
  [col, row]
}

///|
extern "js" fn expose(
  create : () -> Parser,
  feed : (Parser, String, Double, Double) -> FixedArray[String],
  pending : (Parser) -> String,
  finish : (Parser) -> String,
  previous : (String, Int32) -> Int32,
  following : (String, Int32) -> Int32,
  position : (String, Int32, Int32) -> FixedArray[Int32],
) -> Unit =
  #| (create, feed, pending, finish, previous, following, position) => {
  #|   globalThis.__nodeMbt.readlineCore =
  #|     {create, feed, pending, finish, previous, following, position};
  #| }

///|
pub fn install() -> Unit {
  expose(
    parser,
    Parser::feed,
    p => p.pending.to_string(),
    Parser::finish,
    previous,
    following,
    position,
  )
  install_keys()
  install_editing()
  install_history()
}
