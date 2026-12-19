///|
/// The core UTF-8 JS backend calls TextEncoder/TextDecoder. These are the
/// implementations of those globals, so the codec cannot depend on that host.
fn encoding(label : String) -> String {
  match label.to_lower() {
    "utf8" | "utf-8" => "utf8"
    "ucs2" | "ucs-2" | "utf16le" | "utf-16le" => "utf16le"
    "binary" | "latin1" => "latin1"
    "ascii" | "base64" | "base64url" | "hex" as name => name
    _ => ""
  }
}

///|
fn byte_length(text : String, enc : String) -> Int32 {
  let len = text.length()
  match enc {
    "hex" => len / 2
    "ascii" | "latin1" => len
    "utf16le" => len * 2
    "base64" | "base64url" => {
      let n = if text.has_suffix("==") {
        len - 2
      } else if text.has_suffix("=") {
        len - 1
      } else {
        len
      }
      n * 3 / 4
    }
    _ => {
      let mut n = 0
      for c in text {
        n += match c.to_int() {
          _..<0x80 => 1
          _..<0x800 => 2
          _..<0x10000 => 3
          _ => 4
        }
      }
      n
    }
  }
}

///|
fn utf8_into(text : String, output : FixedArray[Byte]) -> (Int32, Int32) {
  let mut read = 0
  let mut written = 0
  for c in text {
    let c = match c.to_int() {
      0xd800..<=0xdfff => '\u{fffd}'
      _ => c
    }
    let width = match c.to_int() {
      _..<0x80 => 1
      _..<0x800 => 2
      _..<0x10000 => 3
      _ => 4
    }
    if width > output.length() - written {
      break
    }
    written += output.set_utf8_char(written, c)
    read += c.utf16_len()
  }
  (read, written)
}

///|
/// A failed continuation consumes only the longest valid prefix. Streaming
/// callers retain an incomplete suffix. A negative count marks a fatal error.
fn utf8_scan(
  bytes : Bytes,
  streaming : Bool,
  fatal : Bool,
  render : Bool,
) -> (String, Int32, Int32) {
  let out = StringBuilder()
  let n = bytes.length()
  let mut i = 0
  let mut units = 0
  while i < n {
    let first = bytes[i].to_int()
    i += 1
    if first <= 127 {
      units += 1
      if render {
        out.write_char(first.to_byte().to_char())
      }
      continue
    }
    let width = match first {
      0xc2..<=0xdf => 2
      0xe0..<=0xef => 3
      0xf0..<=0xf4 => 4
      _ => 0
    }
    let mut cp = first & (0x7f >> width)
    let mut count = 1
    while count < width && i < n {
      let c = bytes[i].to_int()
      if (c & 0xc0) != 0x80 {
        break
      }
      if count == 1 &&
        (
          (first == 0xe0 && c < 0xa0) ||
          (first == 0xed && c >= 0xa0) ||
          (first == 0xf0 && c < 0x90) ||
          (first == 0xf4 && c >= 0x90)
        ) {
        break
      }
      cp = (cp << 6) | (c & 0x3f)
      i += 1
      count += 1
    }
    if count == width {
      units += if width == 4 { 2 } else { 1 }
      if render {
        out.write_char(cp.to_char().unwrap_or('\u{fffd}'))
      }
    } else if count < width && i == n && streaming {
      return (out.to_string(), count, units)
    } else if fatal {
      return ("", -1, 0)
    } else {
      units += 1
      if render {
        out.write_char('\u{fffd}')
      }
    }
  }
  (out.to_string(), 0, units)
}

///|
fn utf8_read(
  bytes : Bytes,
  streaming : Bool,
  fatal : Bool,
  render~ : Bool = true,
) -> (String, Int32) {
  let (text, pending, _) = utf8_scan(bytes, streaming, fatal, render)
  (text, pending)
}

///|
/// Count UTF-16 code units without creating the decoded string. A Buffer
/// can be large enough for the resulting string to exceed the engine limit.
fn utf8_length(bytes : Bytes) -> Int32 {
  utf8_scan(bytes, false, false, false).2
}

///|
fn hex_digit(c : Int32) -> Int32 {
  match c {
    48..<=57 => c - 48
    65..<=70 => c - 55
    97..<=102 => c - 87
    _ => -1
  }
}

///|
fn base64_digit(c : Int32) -> Int32 {
  match c {
    65..<=90 => c - 65
    97..<=122 => c - 71
    48..<=57 => c + 4
    43 | 45 => 62
    47 | 95 => 63
    _ => -1
  }
}

///|
/// Buffer accepts mixed base64 alphabets and ignores invalid digits, whereas
/// hex stops on the first bad pair. Both can produce less than byteLength.
fn write(text : String, output : FixedArray[Byte], enc : String) -> Int32 {
  match enc {
    "utf8" => utf8_into(text, output).1
    "utf16le" => {
      let n = text.length().min(output.length() / 2)
      output.blit_from_string(0, text, 0, n)
      n * 2
    }
    "ascii" | "latin1" => {
      let n = text.length().min(output.length())
      for i in 0..<n {
        output[i] = text[i].to_byte()
      }
      n
    }
    "hex" => {
      let n = (text.length() / 2).min(output.length())
      for i in 0..<n {
        let a = hex_digit(text[2 * i].to_int())
        let b = hex_digit(text[2 * i + 1].to_int())
        if a < 0 || b < 0 {
          return i
        }
        output[i] = ((a << 4) | b).to_byte()
      }
      n
    }
    "base64" | "base64url" => {
      let mut digits = 0
      let mut bits = 0
      let mut n = 0
      for i in 0..<text.length() {
        let c = text[i].to_int()
        if c == 61 || n == output.length() {
          break
        }
        let digit = base64_digit(c)
        if digit < 0 {
          continue
        }
        digits = (digits << 6) | digit
        bits += 6
        if bits >= 8 {
          bits -= 8
          output[n] = (digits >> bits).to_byte()
          n += 1
        }
      }
      n
    }
    _ => 0
  }
}

///|
fn read(bytes : Bytes, enc : String) -> String {
  match enc {
    "utf8" => utf8_read(bytes, false, false).0
    "utf16le" => bytes.to_unchecked_string(len=bytes.length() / 2 * 2)
    "hex" => @hex.encode(bytes)
    "base64" => @base64.encode(bytes)
    "base64url" => @base64.encode(bytes, url_safe=true, padding=false)
    _ => {
      let mask : Byte = if enc == "ascii" { 127 } else { 255 }
      let out = StringBuilder()
      for c in bytes {
        out.write_char((c & mask).to_char())
      }
      out.to_string()
    }
  }
}

///|
/// Return the number of bytes buffered and the total expected width. Node's
/// StringDecoder delays even non-scalar UTF-8 prefixes until the next chunk.
fn trailing(bytes : Bytes, enc : String) -> (Int32, Int32) {
  let n = bytes.length()
  if n == 0 {
    return (0, 0)
  }
  match enc {
    "utf8" =>
      for i = 1; i <= 3 && i <= n; i = i + 1 {
        let tail = bytes[n - i]
        let total = match tail {
          0x80..<=0xbf => continue
          0xc0..<=0xdf => 2
          0xe0..<=0xef => 3
          0xf0..<=0xf7 => 4
          _ => 0
        }
        if total > i {
          return (i, total)
        }
        break
      }
    "utf16le" => {
      if n % 2 != 0 {
        return (1, 2)
      }
      if (bytes[n - 1] & 0xfc) == 0xd8 {
        return (2, 4)
      }
    }
    "base64" | "base64url" => if n % 3 != 0 { return (n % 3, 3) }
    _ => ()
  }
  (0, 0)
}
