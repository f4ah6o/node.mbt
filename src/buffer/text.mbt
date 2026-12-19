///|
/// The web encoding labels and their BOM rules differ from Buffer encodings.
fn web_encoding(name : String) -> String {
  match name.to_lower() {
    "unicode-1-1-utf-8"
    | "unicode11utf8"
    | "unicode20utf8"
    | "utf8"
    | "utf-8"
    | "x-unicode20utf8" => "utf-8"
    "csunicode"
    | "iso-10646-ucs-2"
    | "ucs-2"
    | "unicode"
    | "unicodefeff"
    | "utf-16"
    | "utf-16le" => "utf-16le"
    "unicodefffe" | "utf-16be" => "utf-16be"
    "ansi_x3.4-1968"
    | "ascii"
    | "cp1252"
    | "cp819"
    | "csisolatin1"
    | "ibm819"
    | "iso-8859-1"
    | "iso-ir-100"
    | "iso8859-1"
    | "iso88591"
    | "iso_8859-1"
    | "iso_8859-1:1987"
    | "l1"
    | "latin1"
    | "us-ascii"
    | "windows-1252"
    | "x-cp1252" => "windows-1252"
    _ => ""
  }
}

///|
fn utf16_unit(bytes : Bytes, i : Int32, little : Bool) -> Int32 {
  let a = bytes[i].to_int()
  let b = bytes[i + 1].to_int()
  if little {
    a | (b << 8)
  } else {
    b | (a << 8)
  }
}

///|
fn web_read(
  bytes : Bytes,
  enc : String,
  streaming : Bool,
  fatal : Bool,
) -> (String, Int32) {
  if enc == "utf-8" {
    return utf8_read(bytes, streaming, fatal)
  }
  let out = StringBuilder()
  if enc == "windows-1252" {
    let control = "€\u{81}‚ƒ„…†‡ˆ‰Š‹Œ\u{8d}Ž\u{8f}\u{90}‘’“”•–—˜™š›œ\u{9d}žŸ"
    for b in bytes {
      if b >= 128 && b < 160 {
        out.write_char(
          control[b.to_int() - 128].to_char().unwrap_or('\u{fffd}'),
        )
      } else {
        out.write_char(b.to_char())
      }
    }
    return (out.to_string(), 0)
  }
  let little = enc == "utf-16le"
  let n = bytes.length()
  let mut i = 0
  while i + 1 < n {
    let mut c = utf16_unit(bytes, i, little)
    if c >= 0xd800 && c < 0xdc00 {
      if i + 3 >= n {
        break
      }
      let low = utf16_unit(bytes, i + 2, little)
      if low >= 0xdc00 && low <= 0xdfff {
        c = 65536 + ((c - 0xd800) << 10) + (low - 0xdc00)
        i += 2
      }
    }
    if c >= 0xd800 && c <= 0xdfff {
      if fatal {
        return ("", -1)
      }
      c = 0xfffd
    }
    out.write_char(c.to_char().unwrap_or('\u{fffd}'))
    i += 2
  }
  if i != n {
    if streaming {
      return (out.to_string(), n - i)
    }
    if fatal {
      return ("", -1)
    }
    out.write_char('\u{fffd}')
  }
  (out.to_string(), 0)
}
