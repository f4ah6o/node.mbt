///|
test "header formats and raw deflate window promotion" {
  assert_eq(window_bits(codec("DeflateRaw"), 8), -9)
  assert_eq(window_bits(codec("InflateRaw"), 8), -8)
  assert_eq(window_bits(codec("Gzip"), 15), 31)
  assert_eq(window_bits(codec("Unzip"), 15), 47)
  assert_eq(valid_window(codec("Gzip"), 8), false)
  assert_eq(valid_window(codec("Inflate"), 0), true)
  assert_eq(valid_window(codec("InflateRaw"), 0), false)
}

///|
test "limit is cumulative across chunks" {
  let p = Pump::new(1, 4, 15, false)
  assert_eq(p.advance(8, 1, false, true, false), "again")
  assert_eq(p.advance(8, 0, true, false, false), "limit")
}

///|
test "truncated and concatenated inputs" {
  let p = Pump::new(4, 4, 200, false)
  assert_eq(p.advance(3, 4, true, false, true), "again")
  assert_eq(p.advance(3, 0, false, false, false), "incomplete")
  let partial = Pump::new(6, 2, 200, false)
  assert_eq(partial.advance(7, 0, false, false, false), "done")
  let strict = Pump::new(4, 4, 200, true)
  assert_eq(strict.advance(4, 1, true, false, true), "junk")
}

///|
test "final queued write combines flush requests" {
  assert_eq(output_flush(0, 4, false, 0.0), 0)
  assert_eq(output_flush(2, 4, true, 5.0), 2)
  assert_eq(output_flush(0, 4, true, 0.0), 4)
  assert_eq(output_flush(5, 1, true, 0.0), 1)
  assert_eq(output_flush(3, 5, true, 0.0), 3)
  assert_eq(output_flush(0, 5, true, 0.0), 5)
}

///|
test "convenience buffers grow to one MiB while stream chunks stay fixed" {
  assert_eq(next_capacity(16384, true), 32768)
  assert_eq(next_capacity(16384, false), 16384)
  assert_eq(next_capacity(700000, true), 1048576)
  assert_eq(next_capacity(1048576, true), 1048576)
}

///|
test "a Zstandard frame boundary allows another frame but not strict junk" {
  let p = Pump::new(11, 2, 128, true)
  assert_eq(p.advance(8, 5, true, false, true), "again")
  assert_eq(p.advance(0, 5, true, false, false), "junk")
  let tolerant = Pump::new(11, 2, 128, false)
  assert_eq(tolerant.advance(4, 1, true, false, false), "trailing")
}

///|
test "Castagnoli supports incremental input" {
  let c = crc32c(b"12345", 0U)
  assert_eq(crc32c(b"6789", c), 0xe3069283U)
  assert_eq(crc32c(b"123456789", 0U), 0xe3069283U)
}

///|
test "reset observes pending writes and incomplete wrappers" {
  let gzip = Frame::new(codec("Gzip"))
  gzip.start()
  assert_eq(gzip.reset(), "busy")
  gzip.complete(10, false)
  assert_eq(gzip.reset(), "gzip")
  gzip.complete(8, true)
  assert_eq(gzip.reset(), "reset")
  let raw = Frame::new(codec("DeflateRaw"))
  raw.complete(8, false)
  assert_eq(raw.reset(), "reset")
  let zstd = Frame::new(codec("ZstdCompress"))
  zstd.complete(0, false)
  assert_eq(zstd.reset(), "reset")
  zstd.complete(1, false)
  assert_eq(zstd.reset(), "zstd")
}
