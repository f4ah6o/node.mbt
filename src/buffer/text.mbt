///|
/// The label registry includes a replacement encoding. It can be looked
/// up, even though it cannot be used to construct a decoder.
fn web_label(label : String) -> String {
  match label.to_lower() {
    "csiso2022kr"
    | "hz-gb-2312"
    | "iso-2022-cn"
    | "iso-2022-cn-ext"
    | "iso-2022-kr"
    | "replacement" => "replacement"
    name => web_encoding(name)
  }
}

///|
/// The web encoding labels and their BOM rules differ from Buffer encodings.
fn web_encoding(name : String) -> String {
  // Canonical names from the WHATWG Encoding Standard labels registry.
  match name.to_lower() {
    "unicode-1-1-utf-8"
    | "unicode11utf8"
    | "unicode20utf8"
    | "utf-8"
    | "utf8"
    | "x-unicode20utf8" => "utf-8"
    "866" | "cp866" | "csibm866" | "ibm866" => "ibm866"
    "csisolatin2"
    | "iso-8859-2"
    | "iso-ir-101"
    | "iso8859-2"
    | "iso88592"
    | "iso_8859-2"
    | "iso_8859-2:1987"
    | "l2"
    | "latin2" => "iso-8859-2"
    "csisolatin3"
    | "iso-8859-3"
    | "iso-ir-109"
    | "iso8859-3"
    | "iso88593"
    | "iso_8859-3"
    | "iso_8859-3:1988"
    | "l3"
    | "latin3" => "iso-8859-3"
    "csisolatin4"
    | "iso-8859-4"
    | "iso-ir-110"
    | "iso8859-4"
    | "iso88594"
    | "iso_8859-4"
    | "iso_8859-4:1988"
    | "l4"
    | "latin4" => "iso-8859-4"
    "csisolatincyrillic"
    | "cyrillic"
    | "iso-8859-5"
    | "iso-ir-144"
    | "iso8859-5"
    | "iso88595"
    | "iso_8859-5"
    | "iso_8859-5:1988" => "iso-8859-5"
    "arabic"
    | "asmo-708"
    | "csiso88596e"
    | "csiso88596i"
    | "csisolatinarabic"
    | "ecma-114"
    | "iso-8859-6"
    | "iso-8859-6-e"
    | "iso-8859-6-i"
    | "iso-ir-127"
    | "iso8859-6"
    | "iso88596"
    | "iso_8859-6"
    | "iso_8859-6:1987" => "iso-8859-6"
    "csisolatingreek"
    | "ecma-118"
    | "elot_928"
    | "greek"
    | "greek8"
    | "iso-8859-7"
    | "iso-ir-126"
    | "iso8859-7"
    | "iso88597"
    | "iso_8859-7"
    | "iso_8859-7:1987"
    | "sun_eu_greek" => "iso-8859-7"
    "csiso88598e"
    | "csisolatinhebrew"
    | "hebrew"
    | "iso-8859-8"
    | "iso-8859-8-e"
    | "iso-ir-138"
    | "iso8859-8"
    | "iso88598"
    | "iso_8859-8"
    | "iso_8859-8:1988"
    | "visual" => "iso-8859-8"
    "csiso88598i" | "iso-8859-8-i" | "logical" => "iso-8859-8-i"
    "csisolatin6"
    | "iso-8859-10"
    | "iso-ir-157"
    | "iso8859-10"
    | "iso885910"
    | "l6"
    | "latin6" => "iso-8859-10"
    "iso-8859-13" | "iso8859-13" | "iso885913" => "iso-8859-13"
    "iso-8859-14" | "iso8859-14" | "iso885914" => "iso-8859-14"
    "csisolatin9"
    | "iso-8859-15"
    | "iso8859-15"
    | "iso885915"
    | "iso_8859-15"
    | "l9" => "iso-8859-15"
    "iso-8859-16" => "iso-8859-16"
    "cskoi8r" | "koi" | "koi8" | "koi8-r" | "koi8_r" => "koi8-r"
    "koi8-ru" | "koi8-u" => "koi8-u"
    "csmacintosh" | "mac" | "macintosh" | "x-mac-roman" => "macintosh"
    "dos-874"
    | "iso-8859-11"
    | "iso8859-11"
    | "iso885911"
    | "tis-620"
    | "windows-874" => "windows-874"
    "cp1250" | "windows-1250" | "x-cp1250" => "windows-1250"
    "cp1251" | "windows-1251" | "x-cp1251" => "windows-1251"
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
    "cp1253" | "windows-1253" | "x-cp1253" => "windows-1253"
    "cp1254"
    | "csisolatin5"
    | "iso-8859-9"
    | "iso-ir-148"
    | "iso8859-9"
    | "iso88599"
    | "iso_8859-9"
    | "iso_8859-9:1989"
    | "l5"
    | "latin5"
    | "windows-1254"
    | "x-cp1254" => "windows-1254"
    "cp1255" | "windows-1255" | "x-cp1255" => "windows-1255"
    "cp1256" | "windows-1256" | "x-cp1256" => "windows-1256"
    "cp1257" | "windows-1257" | "x-cp1257" => "windows-1257"
    "cp1258" | "windows-1258" | "x-cp1258" => "windows-1258"
    "x-mac-cyrillic" | "x-mac-ukrainian" => "x-mac-cyrillic"
    "chinese"
    | "csgb2312"
    | "csiso58gb231280"
    | "gb2312"
    | "gb_2312"
    | "gb_2312-80"
    | "gbk"
    | "iso-ir-58"
    | "x-gbk" => "gbk"
    "gb18030" => "gb18030"
    "big5" | "big5-hkscs" | "cn-big5" | "csbig5" | "x-x-big5" => "big5"
    "cseucpkdfmtjapanese" | "euc-jp" | "x-euc-jp" => "euc-jp"
    "csiso2022jp" | "iso-2022-jp" => "iso-2022-jp"
    "csshiftjis"
    | "ms932"
    | "ms_kanji"
    | "shift-jis"
    | "shift_jis"
    | "sjis"
    | "windows-31j"
    | "x-sjis" => "shift_jis"
    "cseuckr"
    | "csksc56011987"
    | "euc-kr"
    | "iso-ir-149"
    | "korean"
    | "ks_c_5601-1987"
    | "ks_c_5601-1989"
    | "ksc5601"
    | "ksc_5601"
    | "windows-949" => "euc-kr"
    "unicodefffe" | "utf-16be" => "utf-16be"
    "csunicode"
    | "iso-10646-ucs-2"
    | "ucs-2"
    | "unicode"
    | "unicodefeff"
    | "utf-16"
    | "utf-16le" => "utf-16le"
    "x-user-defined" => "x-user-defined"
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

///|
/// Stateful decoders are opened once by the host. For stateless single-byte
/// encodings, request the high half of the code page once per runtime.
fn web_codec(enc : String) -> String {
  match enc {
    "utf-8" | "utf-16le" | "utf-16be" | "windows-1252" => ""
    "big5"
    | "euc-jp"
    | "euc-kr"
    | "gb18030"
    | "gbk"
    | "iso-2022-jp"
    | "shift_jis" => enc
    _ => "single"
  }
}

///|
/// ISO-8859-16 (Latin-10) assigns the range 0xa0..0xff below. ICU has
/// no converter for it. The other code pages need only the WHATWG
/// assignments that differ from their platform mappings.
fn web_index(enc : String, load : (String) -> String) -> String {
  let latin10 = "\u{a0}ĄąŁ€„Š§š©Ș«Ź\u{ad}źŻ°±ČłŽ”¶·žčș»ŒœŸżÀÁÂĂÄĆÆÇÈÉÊËÌÍÎÏĐŃÒÓÔŐÖŚŰÙÚÛÜĘȚßàáâăäćæçèéêëìíîïđńòóôőöśűùúûüęțÿ"
  let index = match enc {
    "iso-8859-16" | "x-user-defined" => ""
    "iso-8859-8-i" => load("iso-8859-8")
    _ => load(enc)
  }
  if enc != "iso-8859-16" && enc != "x-user-defined" && index.length() != 128 {
    return ""
  }
  let out = StringBuilder()
  for byte in 128..<256 {
    let value = match enc {
      "iso-8859-16" =>
        if byte < 160 {
          byte
        } else {
          latin10[byte - 160].to_int()
        }
      "x-user-defined" => 0xf780 + byte - 128
      "windows-874" if (byte >= 0xdb && byte <= 0xde) || byte >= 0xfc => 0xfffd
      "windows-1253" if byte == 0xaa => 0xfffd
      "windows-1255" if byte == 0xca => 0x5ba
      "koi8-u" if byte == 0xae => 0x45e
      "koi8-u" if byte == 0xbe => 0x40e
      _ => index[byte - 128].to_int()
    }
    out.write_char(value.to_char().unwrap_or('\u{fffd}'))
  }
  out.to_string()
}

///|
fn single_byte_read(
  input : Bytes,
  index : String,
  fatal : Bool,
) -> (String, Int32) {
  let out = StringBuilder()
  for b in input {
    if b < 128 {
      out.write_char(b.to_char())
    } else {
      let unit = index[b.to_int() - 128]
      if fatal && unit == 0xfffd {
        return ("", -1)
      }
      out.write_char(unit.to_char().unwrap_or('\u{fffd}'))
    }
  }
  (out.to_string(), 0)
}
