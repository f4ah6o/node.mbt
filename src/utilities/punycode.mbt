///|
/// Adapted from f4ah6o/nodecute (MIT), see NOTICE.
let base : Int32 = 36

///|
let tmin : Int32 = 1

///|
let tmax : Int32 = 26

///|
let skew : Int32 = 38

///|
let damp : Int32 = 700

///|
let initial_bias : Int32 = 72

///|
let initial_n : Int32 = 128

///|
let max_int : Int32 = 2147483647

///|
/// Convert a MoonBit UTF-16 string into an array of Unicode scalar code points.
fn ucs2_decode(input : String) -> Array[Int32] {
  let out : Array[Int32] = []
  for c in input {
    out.push(c.to_int())
  }
  out
}

///|
/// Convert an array of Unicode scalar code points into a MoonBit string.
fn ucs2_encode(codepoints : Array[Int32]) -> String {
  let buf = StringBuilder()
  for cp in codepoints {
    if cp >= 0 && cp <= 0x10FFFF {
      buf.write_char(Int32::unsafe_to_char(cp))
    }
  }
  buf.to_string()
}

///|
fn basic_to_digit(code_point : Int32) -> Int32 {
  if code_point >= 0x30 && code_point < 0x3A {
    26 + (code_point - 0x30)
  } else if code_point >= 0x41 && code_point < 0x5B {
    code_point - 0x41
  } else if code_point >= 0x61 && code_point < 0x7B {
    code_point - 0x61
  } else {
    base
  }
}

///|
fn digit_to_basic(digit : Int32) -> Char {
  let cp = digit + 22 + (if digit < 26 { 75 } else { 0 })
  Int32::unsafe_to_char(cp)
}

///|
fn adapt(delta_in : Int32, num_points : Int32, first_time : Bool) -> Int32 {
  let mut delta = if first_time { delta_in / damp } else { delta_in >> 1 }
  delta += delta / num_points
  let mut k = 0
  let threshold = ((base - tmin) * tmax) >> 1
  while delta > threshold {
    delta = delta / (base - tmin)
    k += base
  }
  k + (base - tmin + 1) * delta / (delta + skew)
}

///|
/// Encode a Unicode string into its Punycode ASCII representation (RFC 3492).
fn puny_encode(input : String) -> String {
  let codepoints = ucs2_decode(input)
  let input_length = codepoints.length()
  let out = StringBuilder()

  let mut n = initial_n
  let mut delta = 0
  let mut bias = initial_bias

  for cp in codepoints {
    if cp < 0x80 {
      out.write_char(Int32::unsafe_to_char(cp))
    }
  }

  let basic_length = out.to_string().length()
  let mut handled_cp_count = basic_length
  if basic_length > 0 {
    out.write_char('-')
  }

  while handled_cp_count < input_length {
    let mut m = max_int
    for cp in codepoints {
      if cp >= n && cp < m {
        m = cp
      }
    }
    let handled_plus_one = handled_cp_count + 1
    if m - n > (max_int - delta) / handled_plus_one {
      return ""
    }
    delta += (m - n) * handled_plus_one
    n = m

    for cp in codepoints {
      if cp < n {
        if delta == max_int {
          return ""
        }
        delta += 1
      } else if cp == n {
        let mut q = delta
        let mut k = base
        while true {
          let t = if k <= bias {
            tmin
          } else if k >= bias + tmax {
            tmax
          } else {
            k - bias
          }
          if q < t {
            break
          }
          let q_minus_t = q - t
          let base_minus_t = base - t
          out.write_char(digit_to_basic(t + q_minus_t % base_minus_t))
          q = q_minus_t / base_minus_t
          k += base
        }
        out.write_char(digit_to_basic(q))
        bias = adapt(delta, handled_plus_one, handled_cp_count == basic_length)
        delta = 0
        handled_cp_count += 1
      }
    }
    delta += 1
    n += 1
  }

  out.to_string()
}

///|
/// Decode a Punycode ASCII string into a Unicode string (RFC 3492).
/// Returns an empty string on malformed input; the JS wrapper validates and
/// throws RangeError matching Node.js semantics when needed.
fn puny_decode(input : String) -> String {
  let codes = ucs2_decode(input)
  let input_length = codes.length()
  let output : Array[Int32] = []

  let mut basic = -1
  for i = 0; i < input_length; i = i + 1 {
    if codes[i] == 0x2D {
      basic = i
    }
  }
  let basic_end = if basic < 0 { 0 } else { basic }

  for j = 0; j < basic_end; j = j + 1 {
    if codes[j] >= 0x80 {
      return ""
    }
    output.push(codes[j])
  }

  let mut i = 0
  let mut n = initial_n
  let mut bias = initial_bias
  let mut index = if basic_end > 0 { basic_end + 1 } else { 0 }

  while index < input_length {
    let oldi = i
    let mut w = 1
    let mut k = base
    while true {
      if index >= input_length {
        return ""
      }
      let digit = basic_to_digit(codes[index])
      index += 1
      if digit >= base {
        return ""
      }
      if digit > (max_int - i) / w {
        return ""
      }
      i += digit * w
      let t = if k <= bias {
        tmin
      } else if k >= bias + tmax {
        tmax
      } else {
        k - bias
      }
      if digit < t {
        break
      }
      let base_minus_t = base - t
      if w > max_int / base_minus_t {
        return ""
      }
      w *= base_minus_t
      k += base
    }

    let out_len = output.length() + 1
    bias = adapt(i - oldi, out_len, oldi == 0)
    if i / out_len > max_int - n {
      return ""
    }
    n += i / out_len
    if n > 0x10FFFF || (n >= 0xD800 && n <= 0xDFFF) {
      return ""
    }
    i = i % out_len

    output.insert(i, n)
    i += 1
  }

  ucs2_encode(output)
}
