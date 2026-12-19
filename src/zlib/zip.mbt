///|
/// The classic ZIP index uses unsigned 32-bit fields. This engine cannot
/// represent a Buffer over Int32::MAX, so reject those sizes and offsets
/// before arithmetic. CRC and attribute fields retain all 32 bits.
fn zip16(bytes : Bytes, at : Int32) -> Int32 {
  bytes[at].to_int() | (bytes[at + 1].to_int() << 8)
}

///|
fn zip32(bytes : Bytes, at : Int32) -> Int32 {
  zip16(bytes, at) | (zip16(bytes, at + 2) << 16)
}

///|
/// Entry names are archive-relative, independent of host path conventions.
fn zip_name(name : String) -> Bool {
  if name.is_empty() ||
    name.has_prefix("/") ||
    name.contains("\\") ||
    name.contains("\u0000") ||
    name.contains(":") {
    return false
  }
  for part in name.split("/") {
    if part == ".." || part == "." {
      return false
    }
  }
  true
}

///|
/// A ZIP64 count may exceed 65534 while every offset still fits into a
/// normal JS buffer. Reject fields beyond the runtime's byte address space.
fn zip_small64(bytes : Bytes, at : Int32) -> Int32 {
  let lower = zip32(bytes, at)
  if lower < 0 || zip32(bytes, at + 4) != 0 {
    -1
  } else {
    lower
  }
}

///|
/// Search at most the fixed trailer and the longest possible comment.
/// Derive any self-extracting prefix from the physical directory offset.
fn zip_find_end(
  bytes : Bytes,
  total : Int32,
  found : (Int32, Int32, Int32, Int32, Int32) -> Unit,
) -> String {
  let len = bytes.length()
  if total < len {
    return "invalid archive size"
  }
  let mut at = len - 22
  while at >= 0 && len - at <= 65557 {
    if zip32(bytes, at) != 0x06054b50 || zip16(bytes, at + 20) != len - at - 22 {
      at -= 1
      continue
    }
    let mut count = zip16(bytes, at + 10)
    let mut size = zip32(bytes, at + 12)
    let mut start = zip32(bytes, at + 16)
    if zip32(bytes, at + 4) != 0 || zip16(bytes, at + 8) != count {
      return "multi-disk"
    }
    let mut physical = total - len + at
    if count == 65535 || size == -1 || start == -1 {
      // A fixed ZIP64 directory record and its locator precede the classic
      // end record. Unrecognized extended sectors cannot be skipped safely.
      let record = at - 76
      let locator = at - 20
      if record < 0 ||
        zip32(bytes, locator) != 0x07064b50 ||
        zip32(bytes, record) != 0x06064b50 ||
        zip_small64(bytes, record + 4) != 44 {
        return "zip64"
      }
      if zip32(bytes, locator + 4) != 0 ||
        zip32(bytes, locator + 16) != 1 ||
        zip32(bytes, record + 16) != 0 ||
        zip32(bytes, record + 20) != 0 {
        return "multi-disk"
      }
      let wide_count = zip_small64(bytes, record + 32)
      let wide_size = zip_small64(bytes, record + 40)
      let wide_offset = zip_small64(bytes, record + 48)
      let location = zip_small64(bytes, locator + 8)
      if wide_count < 0 || wide_size < 0 || wide_offset < 0 || location < 0 {
        return "zip64"
      }
      if zip_small64(bytes, record + 24) != wide_count {
        return "multi-disk"
      }
      if (count != 65535 && count != wide_count) ||
        (size != -1 && size != wide_size) ||
        (start != -1 && start != wide_offset) ||
        location - wide_size != wide_offset {
        return "inconsistent wide directory"
      }
      physical -= 76
      count = wide_count
      size = wide_size
      start = wide_offset
    }
    if start < 0 ||
      size < 0 ||
      size > physical ||
      start > physical - size ||
      count > size / 46 {
      return "invalid central directory range"
    }
    found(count, physical - size, size, physical - size - start, at + 22)
    return ""
  }
  "end of central directory not found"
}

///|
/// ZIP64 extra values appear in a fixed order, omitting fields whose
/// ordinary header value is not a sentinel. Each range is checked against
/// the extra-field boundary, independently of the full record length.
fn zip_expand_fields(
  bytes : Bytes,
  base : Int32,
  width : Int32,
  size : Int32,
  stored : Int32,
  offset : Int32,
  disk : Int32,
) -> (Int32, Int32, Int32, Int32) {
  if size != -1 && stored != -1 && offset != -1 && disk != 65535 {
    return (size, stored, offset, disk)
  }
  let end = base + width
  let mut at = base
  while at <= end - 4 {
    let tag = zip16(bytes, at)
    let part = zip16(bytes, at + 2)
    at += 4
    if part > end - at {
      break
    }
    if tag != 1 {
      at += part
      continue
    }
    let last = at + part
    let take = fn(value : Int32) -> Int32 {
      if value != -1 {
        return value
      }
      if at > last - 8 {
        return -1
      }
      let wide = zip_small64(bytes, at)
      at += 8
      wide
    }
    let length = take(size)
    let compressed = take(stored)
    let location = take(offset)
    let volume = if disk != 65535 {
      disk
    } else if at <= last - 4 {
      zip32(bytes, at)
    } else {
      -1
    }
    return (length, compressed, location, volume)
  }
  (-1, -1, -1, -1)
}

///|
/// A member's fixed central record is followed by a name, extras and
/// comment, all length-prefixed. Preserve offsets into the supplied buffer
/// so the JS adapter only copies the bytes it needs to keep.
fn zip_central(
  bytes : Bytes,
  at : Int32,
  found : (
    Int32,
    Int32,
    Int32,
    Int32,
    Int32,
    Int32,
    Int32,
    Int32,
    Int32,
    Int32,
    Int32,
    Int32,
    Int32,
  ) -> Unit,
) -> String {
  if at < 0 || bytes.length() - at < 46 || zip32(bytes, at) != 0x02014b50 {
    return "invalid central directory header"
  }
  let flags = zip16(bytes, at + 8)
  if (flags & 0x2041) != 0 {
    return "encrypted"
  }
  let n = zip16(bytes, at + 28)
  let x = zip16(bytes, at + 30)
  let c = zip16(bytes, at + 32)
  if n == 0 || n + x + c > bytes.length() - at - 46 {
    return "invalid central directory lengths"
  }
  let codec = zip16(bytes, at + 10)
  let (size, stored, local_offset, disk) = zip_expand_fields(
    bytes,
    at + 46 + n,
    x,
    zip32(bytes, at + 24),
    zip32(bytes, at + 20),
    zip32(bytes, at + 42),
    zip16(bytes, at + 34),
  )
  if disk != 0 {
    return "multi-disk"
  }
  if stored < 0 || size < 0 || local_offset < 0 {
    return "zip64"
  }
  if codec == 0 && stored != size {
    return "stored entry size mismatch"
  }
  let first = at + 46
  found(
    flags,
    codec,
    zip32(bytes, at + 12),
    zip32(bytes, at + 16),
    stored,
    size,
    bytes[at + 5].to_int(),
    zip32(bytes, at + 38),
    local_offset,
    first,
    first + n,
    first + n + x,
    first + n + x + c,
  )
  ""
}

///|
fn zip_local_length(bytes : Bytes) -> Int32 {
  if bytes.length() < 30 || zip32(bytes, 0) != 0x04034b50 {
    return -1
  }
  30 + zip16(bytes, 26) + zip16(bytes, 28)
}

///|
fn zip_check_local(
  bytes : Bytes,
  name : Bytes,
  flags : Int32,
  codec : Int32,
  crc : Int32,
  stored : Int32,
  size : Int32,
) -> String {
  if zip_local_length(bytes) != bytes.length() ||
    zip16(bytes, 26) != name.length() {
    return "invalid local header length"
  }
  if zip16(bytes, 6) != flags || zip16(bytes, 8) != codec {
    return "local and central metadata differ"
  }
  for index = 0; index < name.length(); index = index + 1 {
    if bytes[30 + index] != name[index] {
      return "local and central names differ"
    }
  }
  if (flags & 8) == 0 {
    let (length, compressed, _, _) = zip_expand_fields(
      bytes,
      30 + name.length(),
      zip16(bytes, 28),
      zip32(bytes, 22),
      zip32(bytes, 18),
      0,
      0,
    )
    if zip32(bytes, 14) != crc || compressed != stored || length != size {
      return "local and central sizes or checksum differ"
    }
  }
  ""
}

///|
/// Data descriptors can be 32- or 64-bit and the leading signature is
/// optional. A streaming local header may reserve 64-bit counts even when
/// the central record fits fully into ZIP32.
fn zip_descriptor_size(
  data : Bytes,
  crc : Int32,
  stored : Int32,
  size : Int32,
  wide : Bool,
) -> Int32 {
  let length = if wide { 20 } else { 12 }
  if data.length() < length {
    return -1
  }
  let at = if data.length() >= length + 4 && zip32(data, 0) == 0x08074b50 {
    4
  } else {
    0
  }
  if zip32(data, at) != crc || zip32(data, at + 4) != stored {
    return -1
  }
  if wide {
    if zip32(data, at + 8) != 0 ||
      zip32(data, at + 12) != size ||
      zip32(data, at + 16) != 0 {
      return -1
    }
  } else if zip32(data, at + 8) != size {
    return -1
  }
  at + length
}

///|
fn zip_extras(bytes : Bytes, field : (Int32, Int32, Int32) -> Unit) -> Bool {
  let mut pos = 0
  while pos < bytes.length() {
    if bytes.length() - pos < 4 {
      return false
    }
    let width = zip16(bytes, pos + 2)
    if width > bytes.length() - pos - 4 {
      return false
    }
    field(zip16(bytes, pos), pos + 4, width)
    pos += 4 + width
  }
  true
}

///|
fn zip_timestamp(
  year : Int32,
  month : Int32,
  day : Int32,
  hour : Int32,
  minute : Int32,
  second : Int32,
) -> Int32 {
  if year < 1980 {
    return 0x00210000
  }
  if year > 2107 {
    return (0xff9f << 16) | 0xbf7d
  }
  let date = ((year - 1980) << 9) | (month << 5) | day
  let time = (hour << 11) | (minute << 5) | (second >> 1)
  (date << 16) | time
}

///|
fn zip_time_extra(seconds : Int32) -> Bytes {
  let out = @buffer.Buffer(capacity=9)
  out.write_int_le(0x00055455)
  out.write_byte(b'\x01')
  out.write_int_le(seconds)
  out.to_bytes()
}

///|
/// Build a local or a central record. Streaming members reserve their sizes
/// locally and publish them once, in a trailing descriptor and the index.
fn zip_header(
  central : Bool,
  name : Bytes,
  extra : Bytes,
  comment : Bytes,
  flags : Int32,
  codec : Int32,
  stamp : Int32,
  crc : Int32,
  stored : Int32,
  size : Int32,
  origin : Int32,
  attrs : Int32,
  offset : Int32,
) -> Bytes {
  let streaming = (flags & 8) != 0
  let reserve = streaming && !central
  let extra_size = extra.length() + (if reserve { 20 } else { 0 })
  if name.length() > 65535 || comment.length() > 65535 || extra_size > 65535 {
    return b""
  }
  let version = if codec == 93 { 63 } else if streaming { 45 } else { 20 }
  let out = @buffer.Buffer(
    capacity=46 + name.length() + extra_size + comment.length(),
  )
  if central {
    out.write_int_le(0x02014b50)
    out.write_uint16_le(((origin << 8) | version).to_uint16())
  } else {
    out.write_int_le(0x04034b50)
  }
  out.write_uint16_le(version.to_uint16())
  out.write_uint16_le(flags.to_uint16())
  out.write_uint16_le(codec.to_uint16())
  out.write_int_le(stamp)
  out.write_int_le(if reserve { 0 } else { crc })
  out.write_int_le(if reserve { -1 } else { stored })
  out.write_int_le(if reserve { -1 } else { size })
  out.write_uint16_le(name.length().to_uint16())
  out.write_uint16_le(extra_size.to_uint16())
  if central {
    out.write_uint16_le(comment.length().to_uint16())
    out.write_int_le(0)
    out.write_int_le(attrs)
    out.write_int_le(offset)
  }
  out.write_bytesview(name[:])
  if reserve {
    out.write_int_le(0x00100001)
    out.write_int64_le(0L)
    out.write_int64_le(0L)
  }
  out.write_bytesview(extra[:])
  if central {
    out.write_bytesview(comment[:])
  }
  out.to_bytes()
}

///|
fn zip_descriptor(crc : Int32, stored : Int32, size : Int32) -> Bytes {
  let out = @buffer.Buffer(capacity=24)
  out.write_int_le(0x08074b50)
  out.write_int_le(crc)
  out.write_int64_le(stored.to_int64())
  out.write_int64_le(size.to_int64())
  out.to_bytes()
}

///|
fn zip_end(
  count : Int32,
  size : Int32,
  offset : Int32,
  comment : Bytes,
) -> Bytes {
  if count < 0 ||
    size < 0 ||
    count > size / 46 ||
    offset < 0 ||
    size > 0x7fffffff - offset ||
    comment.length() > 65535 {
    return b""
  }
  let wide = count >= 65535
  let out = @buffer.Buffer(
    capacity=(if wide { 98 } else { 22 }) + comment.length(),
  )
  if wide {
    out.write_int_le(0x06064b50)
    out.write_int64_le(44L)
    out.write_uint16_le(0x032d)
    out.write_uint16_le(45)
    out.write_int64_le(0L)
    out.write_int64_le(count.to_int64())
    out.write_int64_le(count.to_int64())
    out.write_int64_le(size.to_int64())
    out.write_int64_le(offset.to_int64())
    out.write_int_le(0x07064b50)
    out.write_int_le(0)
    out.write_int64_le((offset + size).to_int64())
    out.write_int_le(1)
  }
  out.write_int_le(0x06054b50)
  out.write_int_le(0)
  out.write_uint16_le(count.min(65535).to_uint16())
  out.write_uint16_le(count.min(65535).to_uint16())
  out.write_int_le(size)
  out.write_int_le(offset)
  out.write_uint16_le(comment.length().to_uint16())
  out.write_bytesview(comment[:])
  out.to_bytes()
}

///|
extern "js" fn bind_zip(
  safe : (String) -> Bool,
  find_end : (Bytes, Int32, (Int32, Int32, Int32, Int32, Int32) -> Unit) -> String,
  central : (
    Bytes,
    Int32,
    (
      Int32,
      Int32,
      Int32,
      Int32,
      Int32,
      Int32,
      Int32,
      Int32,
      Int32,
      Int32,
      Int32,
      Int32,
      Int32,
    ) -> Unit,
  ) -> String,
  local_length : (Bytes) -> Int32,
  check_local : (Bytes, Bytes, Int32, Int32, Int32, Int32, Int32) -> String,
  descriptor_size : (Bytes, Int32, Int32, Int32, Bool) -> Int32,
  extras : (Bytes, (Int32, Int32, Int32) -> Unit) -> Bool,
  timestamp : (Int32, Int32, Int32, Int32, Int32, Int32) -> Int32,
  time_extra : (Int32) -> Bytes,
  header : (
    Bool,
    Bytes,
    Bytes,
    Bytes,
    Int32,
    Int32,
    Int32,
    Int32,
    Int32,
    Int32,
    Int32,
    Int32,
    Int32,
  ) -> Bytes,
  descriptor : (Int32, Int32, Int32) -> Bytes,
  trailer : (Int32, Int32, Int32, Bytes) -> Bytes,
) -> Unit =
  #| (safe, findEnd, central, localLength, checkLocal, descriptorSize, extras, timestamp,
  #|  timeExtra, header, descriptor, trailer) => {
  #|   globalThis.__nodeMbt.zipCore = {safe, findEnd, central, localLength, checkLocal, descriptorSize,
  #|     extras, timestamp, timeExtra, header, descriptor, trailer};
  #| }

///|
fn install_zip() -> Unit {
  bind_zip(
    zip_name, zip_find_end, zip_central, zip_local_length, zip_check_local, zip_descriptor_size,
    zip_extras, zip_timestamp, zip_time_extra, zip_header, zip_descriptor, zip_end,
  )
}
