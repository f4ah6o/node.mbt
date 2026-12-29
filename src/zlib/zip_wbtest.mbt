///|
test "ZIP members must remain relative to the archive" {
  assert_true(zip_name("folder/plain.txt"))
  assert_true(zip_name("日本語/"))
  assert_false(zip_name(""))
  assert_false(zip_name("/etc"))
  assert_false(zip_name("a/../b"))
  assert_false(zip_name("a\\b"))
  assert_false(zip_name("c:relative"))
  assert_false(zip_name("a\u0000b"))
}

///|
test "local and central records retain filename, timestamp, sizes and crc" {
  let name = b"file"
  let stamp = zip_timestamp(2020, 2, 3, 4, 5, 6)
  let extra = zip_time_extra(10001)
  let header = zip_header(
    false, name, extra, b"", 2048, 8, stamp, -123, 7, 8, 3, 0, 0,
  )
  assert_eq(zip_local_length(header, 0), 43)
  assert_eq(
    zip_check_local(header, 0, header.length(), name, 2048, 8, -123, 7, 8),
    "",
  )
  assert_false(
    zip_check_local(header, 0, header.length(), name, 2048, 8, 23, 7, 8).is_empty(),
  )
  assert_false(
    zip_check_local(header, 0, header.length(), b"name", 2048, 8, -123, 7, 8).is_empty(),
  )
  let central = zip_header(
    true, name, extra, b"foo", 2048, 8, stamp, -123, 7, 8, 3, 0, 0,
  )
  let positions = []
  assert_eq(
    zip_central(central, 0, (
      flags,
      algorithm,
      dos,
      crc,
      stored,
      size,
      os,
      _,
      offset,
      first,
      n,
      x,
      end,
    ) => {
      for
        item in [
          flags, algorithm, dos, crc, stored, size, os, offset, first, n, x, end,
        ] {
        positions.push(item)
      }
    }),
    "",
  )
  assert_eq(positions, [2048, 8, stamp, -123, 7, 8, 3, 0, 46, 50, 59, 62])
  let fields = []
  assert_true(
    zip_extras(extra, (id, start, size) => fields.push((id, start, size))),
  )
  assert_eq(fields, [(0x5455, 4, 5)])
  assert_false(zip_extras(b"abc", (_, _, _) => ()))
}

///|
test "find ZIP end after prefix and validate declared directory size" {
  let tail = zip_end(1, 58, 42, b"sample")
  let found = []
  let capture = (count, start, length, prefix, comment) => {
    found.push((count, start, length, prefix, comment))
  }
  assert_eq(zip_find_end(tail, 135, capture, _ => ()), "")
  assert_eq(found, [(1, 49, 58, 7, 22)])
  assert_false(zip_find_end(tail, 28, capture, _ => ()).is_empty())
  assert_false(zip_find_end(b"", 0, capture, _ => ()).is_empty())
  assert_eq(zip_end(65535, 0, 0, b""), b"")
}

///|
test "streaming ZIP member reserves local sizes and supplies a descriptor" {
  let header = zip_header(false, b"x", b"", b"", 2056, 8, 0, 0, 0, 0, 3, 0, 0)
  assert_eq(zip_local_length(header, 0), 51)
  assert_eq(
    zip_check_local(header, 0, header.length(), b"x", 2056, 8, -1, 100, 200),
    "",
  )
  let descriptor = zip_descriptor(-1, 100, 200)
  assert_eq(zip_descriptor_size(descriptor, -1, 100, 200, true), 24)
  assert_eq(zip_descriptor_size(descriptor, -1, 99, 200, true), -1)
  assert_eq(zip_descriptor_size(b"", 0, 0, 0, false), -1)
}

///|
test "wide directory counts round-trip with a prefix and a regular comment" {
  for count in [65534, 65535, 65536] {
    let extra = if count < 65535 { 0 } else { 76 }
    let size = count * 47
    let start = count * 31
    let end = zip_end(count, size, start.to_double(), b"comment")
    assert_eq(end.length(), extra + 29)
    let found = []
    let capture = (n, at, width, prefix, comment) => {
      found.push((n, at, width, prefix, comment))
    }
    let total = 9 + start + size + end.length()
    assert_eq(zip_find_end(end, total, capture, _ => ()), "")
    assert_eq(found, [(count, start + 9, size, 9, 22 + extra)])
  }
}

///|
test "wide member fields consume values only for header sentinels" {
  let extra = b"\x01\x00\x10\x00\x0a\x00\x00\x00\x00\x00\x00\x00\x08\x00\x00\x00\x00\x00\x00\x00"
  let pair = zip_expand_fields(extra, 0, extra.length(), -1, -1, 12, 0)
  assert_eq(pair, Ok((10, 8, 12, 0)))
  let narrow = zip_expand_fields(extra, 0, extra.length(), 12, -1, -1, 0)
  assert_eq(narrow, Ok((12, 10, 8, 0)))
  let short = zip_expand_fields(extra, 0, extra.length() - 1, -1, -1, 0, 0)
  assert_eq(short, Err("extra field is malformed"))
  let full = zip_expand_fields(extra, 0, extra.length(), 12, -1, 5, 0)
  assert_eq(full, Ok((12, 8, 5, 0)))
}

///|
test "local offsets address a bounded span of a larger archive" {
  let header = zip_header(
    false, b"file", b"", b"", 2048, 0, 0, 11, 3, 3, 3, 0, 0,
  )
  let bytes = @buffer.Buffer()
  bytes.write_bytesview(b"stub"[:])
  bytes.write_bytesview(header[:])
  bytes.write_bytesview(b"abc"[:])
  let source = bytes.to_bytes()
  assert_eq(zip_local_length(source, 4), 34)
  assert_eq(zip_local_length(source, -1), -1)
  assert_eq(zip_local_length(source, 12), -1)
  assert_eq(zip_check_local(source, 4, 34, b"file", 2048, 0, 11, 3, 3), "")
  for span in [-1, 29, 33, 35, 0x7fffffff] {
    assert_false(
      zip_check_local(source, 4, span, b"file", 2048, 0, 11, 3, 3).is_empty(),
    )
  }
}

///|
test "unsigned offsets and Zip64 offsets use distinct directory fields" {
  let normal = zip_header(
    true, b"x", b"", b"", 2048, 0, 0, 0, 0, 0, 3, 0, 4294967294.0,
  )
  assert_eq(normal.length(), 47)
  assert_eq(zip32(normal, 42), -2)
  let wide = zip_header(
    true, b"x", b"", b"", 2048, 0, 0, 0, 0, 0, 3, 0, 4294967299.0,
  )
  assert_eq(zip16(wide, 6), 45)
  assert_eq(zip16(wide, 30), 12)
  assert_eq(zip32(wide, 42), -1)
  assert_eq(zip32(wide, 47), 0x00080001)
  assert_eq(zip32(wide, 51), 3)
  assert_eq(zip32(wide, 55), 1)
  let trailer = zip_end(1, wide.length(), 4294967330.0, b"")
  assert_eq(trailer.length(), 98)
  assert_eq(zip32(trailer, 48), 34)
  assert_eq(zip32(trailer, 52), 1)
  assert_eq(zip32(trailer, 64), 34 + wide.length())
  assert_eq(zip32(trailer, 92), -1)
}

///|
test "wide tail requests stay bounded and require a locator" {
  let trailer = zip_end(65535, 65535 * 46, 0, b"")
  let tail = trailer[56:].to_owned()
  let requested = []
  let check = fn(total : Int32) {
    zip_find_end(tail, total, (_, _, _, _, _) => (), n => requested.push(n))
  }
  let pos = 65535 * 46
  assert_false(check(pos + trailer.length() + 72000).is_empty())
  assert_eq(requested, [pos])
  assert_false(check(pos + trailer.length() + 1024 * 1024 + 1).is_empty())
  assert_eq(requested, [pos])
}
