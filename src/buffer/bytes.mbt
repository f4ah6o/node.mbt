///|
/// The pool begins at a cache-line-aligned offset within its backing store.
/// Align relative to that offset, retaining the gap between adjacent views.
fn aligned_offset(offset : Int32, anchor : Int32, alignment : Int32) -> Int32 {
  guard offset >= 0 &&
    anchor >= 0 &&
    alignment > 0 &&
    (alignment & (alignment - 1)) == 0 else {
    return -1
  }
  let padding = (anchor - offset) & (alignment - 1)
  if offset > 0x7fffffff - padding {
    -1
  } else {
    offset + padding
  }
}

///|
fn compare(a : Bytes, b : Bytes) -> Int32 {
  for i in 0..<a.length().min(b.length()) {
    if a[i] < b[i] {
      return -1
    }
    if a[i] > b[i] {
      return 1
    }
  }
  a.length().compare(b.length())
}

///|
fn find(
  bytes : Bytes,
  needle : Bytes,
  offset : Int32,
  end : Int32,
  backwards : Bool,
  wide : Bool,
  text : Bool,
) -> Int32 {
  // An offset is relative to the whole view, even with a smaller end.
  // The string path excludes an unmatched trailing byte before counting
  // UTF-16 code units. A byte needle sees that byte for offset arithmetic.
  let len = if wide && text { bytes.length() & -2 } else { bytes.length() }
  let end = end.clamp(min=0, max=len)
  let end = if wide { end & -2 } else { end }
  let offset = if offset < 0 { offset + len } else { offset }
  if needle.is_empty() {
    return offset.clamp(min=0, max=end)
  }
  if (backwards && offset < 0) || needle.length() > end {
    return -1
  }
  let start = offset.clamp(min=0, max=end)
  if !backwards && start > end - needle.length() {
    return -1
  }
  if wide {
    let size = needle.length() & -2
    if size == 0 {
      return -1
    }
    let last = end - size
    // Only a forward text search rounds an odd offset up.
    let mut i = if backwards {
      start.min(last) & -2
    } else if text {
      start + (start & 1)
    } else {
      start & -2
    }
    while i >= 0 && i <= last {
      if bytes.range_equal(start=i, needle, other_start=0, len=size) {
        return i
      }
      i += if backwards { -2 } else { 2 }
    }
    return -1
  }
  if backwards {
    let stop = start + needle.length().min(end - start)
    bytes[:stop].rev_find(needle).unwrap_or(-1)
  } else {
    match bytes[start:end].find(needle) {
      Some(n) => start + n
      None => -1
    }
  }
}

///|
fn swap(bytes : FixedArray[Byte], width : Int32) -> Unit {
  for i = 0; i < bytes.length(); i = i + width {
    for j in 0..<(width / 2) {
      bytes.swap(i + j, i + width - 1 - j)
    }
  }
}

///|
/// Node's variable-width integer APIs allow up to six bytes, so doubles
/// represent the complete signed and unsigned ranges exactly.
fn read_int(
  bytes : Bytes,
  start : Int32,
  size : Int32,
  le : Bool,
  signed : Bool,
) -> Double {
  let most = if le { start + size - 1 } else { start }
  let mut value = if signed && bytes[most] >= 128 { -1.0 } else { 0.0 }
  for i in 0..<size {
    let offset = if le { most - i } else { most + i }
    value = value * 256.0 + bytes[offset].to_double()
  }
  value
}

///|
fn write_int(
  bytes : FixedArray[Byte],
  start : Int32,
  size : Int32,
  le : Bool,
  value : Double,
) -> Int32 {
  let mut value = value.trunc()
  for i in 0..<size {
    let offset = if le { start + i } else { start + size - 1 - i }
    bytes[offset] = (value % 256.0).to_int().to_byte()
    value = (value / 256.0).floor()
  }
  start + size
}
