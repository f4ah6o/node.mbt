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
/// Prefer the host ICU tables. The JS and small builds still have Unicode
/// properties for emoji and marks, plus the common East Asian wide ranges.
extern "js" fn width_reader() -> (Int32) -> Int32 =
  #| () => {
  #|   const intl = globalThis.__nodeMbt?.host?.intl;
  #|   if (intl) return code => intl('columnWidth', code);
  #|   return code => {
  #|     if (code === 0xad) return 1;
  #|     const text = String.fromCodePoint(code);
  #|     if (/\p{Emoji_Presentation}/u.test(text)) return 2;
  #|     if (/[\p{Mn}\p{Me}\p{Cf}\p{Cc}\p{Emoji_Modifier}]/u.test(text)) return 0;
  #|     return -1;
  #|   };
  #| }

///|
/// Keep only the native operation, captured while the bootstrap host exists.
let unicode_width : (Int32) -> Int32 = width_reader()

///|
fn cell_width(code : Int32) -> Int32 {
  if code < 0x20 || code == 0x7f {
    return 0
  }
  if code < 0x7f {
    return 1
  }
  let width = unicode_width(code)
  if width >= 0 {
    return width
  }
  if (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff01 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f200 && code <= 0x1f251) ||
    (code >= 0x20000 && code <= 0x3fffd) {
    2
  } else {
    1
  }
}

///|
fn position(text : String, columns : Int32, tabs : Int32) -> FixedArray[Int32] {
  // Tab stops are relative to the logical line, not the last soft wrap.
  // With an exact fit, a following newline consumes the pending wrap.
  let mut offset = 0
  let mut rows = 0
  for ch in text {
    let code = ch.to_int()
    if code == 10 {
      rows += if columns > 0 && offset > 0 {
        (offset - 1) / columns + 1
      } else {
        1
      }
      offset = 0
    } else if code == 9 {
      offset += tabs - offset % tabs
    } else {
      let width = cell_width(code)
      if columns > 0 && width == 2 && (offset + 1) % columns == 0 {
        offset += 1
      }
      offset += width
    }
  }
  if columns > 0 {
    [offset % columns, rows + offset / columns]
  } else {
    [offset, rows]
  }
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
