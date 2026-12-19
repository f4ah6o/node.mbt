///|
/// Node's modes are distinct from the compression format's native API. Keep
/// framing and end-of-input policy independent from the host library calls.
fn codec(name : String) -> Int32 {
  match name {
    "Deflate" => 1
    "Inflate" => 2
    "Gzip" => 3
    "Gunzip" => 4
    "DeflateRaw" => 5
    "InflateRaw" => 6
    "Unzip" => 7
    "BrotliDecompress" => 8
    "BrotliCompress" => 9
    "ZstdCompress" => 10
    "ZstdDecompress" => 11
    _ => 0
  }
}

///|
fn window_bits(mode : Int32, bits : Int32) -> Int32 {
  match mode {
    3 | 4 => bits + 16
    5 => -bits.max(9)
    6 => -bits
    7 => bits + 32
    _ => bits
  }
}

///|
fn finish_flag(mode : Int32) -> Int32 {
  if mode < 8 {
    4
  } else {
    2
  }
}

///|
fn maximum_flush(mode : Int32) -> Int32 {
  match mode {
    8 | 9 => 3
    10 | 11 => 2
    _ => 5
  }
}

///|
fn full_flush(mode : Int32) -> Int32 {
  if mode < 8 {
    3
  } else {
    1
  }
}

///|
/// The final buffered write also owns the end marker. Z_BLOCK ends only
/// a deflate block, so its numeric value (5) overstates its strength.
fn output_flush(
  requested : Int32,
  finish : Int32,
  ending : Bool,
  queued : Double,
) -> Int32 {
  if !ending || queued > 0.0 {
    return requested
  }
  if requested == 5 && finish > 0 {
    return finish
  }
  if finish == 5 && requested > 0 {
    return requested
  }
  requested.max(finish)
}

///|
/// A convenience method already owns the whole result. Grow only that
/// buffer, leaving stream chunk boundaries and backpressure unchanged.
fn next_capacity(size : Int32, collecting : Bool) -> Int32 {
  if collecting {
    (size * 2).min(1048576)
  } else {
    size
  }
}

///|
/// Decoders that parse their own header accept windowBits=0.
fn valid_window(mode : Int32, bits : Int32) -> Bool {
  if bits == 0 {
    return mode == 2 || mode == 4 || mode == 7
  }
  bits >= (if mode == 3 { 9 } else { 8 }) && bits <= 15
}

///|
/// A frame may be reset before its first write, or after a complete end.
/// Gzip and Zstandard cannot discard an emitted fragment and then write a
/// new frame behind that fragment. The resulting stream could not be read.
priv struct Frame {
  mode : Int32
  mut pending : Bool
  mut partial : Bool
}

///|
fn Frame::new(mode : Int32) -> Frame {
  { mode, pending: false, partial: false, }
}

///|
fn Frame::start(self : Frame) -> Unit {
  self.pending = true
}

///|
fn Frame::complete(self : Frame, produced : Int32, ended : Bool) -> Unit {
  self.pending = false
  self.partial = !ended && (self.partial || produced > 0)
}

///|
fn Frame::reset(self : Frame) -> String {
  if self.pending {
    return "busy"
  }
  if self.partial {
    if self.mode == 3 {
      return "gzip"
    }
    if self.mode == 10 {
      return "zstd"
    }
  }
  self.partial = false
  "reset"
}

///|
priv struct Pump {
  mode : Int32
  flush : Int32
  limit : Double
  reject_trailing : Bool
  mut written : Double
}

///|
fn Pump::new(
  mode : Int32,
  flush : Int32,
  limit : Double,
  reject : Bool,
) -> Pump {
  { mode, flush, limit, reject_trailing: reject, written: 0.0, }
}

///|
/// A single input may produce many output chunks. Stop only when the codec
/// consumes the chunk, finishes, or reports an error. Concatenated gzip and
/// zstd frames remain readable; the same is not true of a raw deflate tail.
fn Pump::advance(
  self : Pump,
  produced : Int32,
  remaining : Int32,
  ended : Bool,
  more : Bool,
  chain : Bool,
) -> String {
  self.written += produced.to_double()
  if self.written > self.limit {
    return "limit"
  }
  if ended {
    if remaining > 0 {
      if self.reject_trailing && (self.mode != 11 || !chain) {
        return "junk"
      }
      return if chain { "again" } else { "trailing" }
    }
    return "done"
  }
  if more {
    return "again"
  }
  if self.flush == finish_flag(self.mode) {
    return "incomplete"
  }
  "done"
}

///|
/// CRC-32C (Castagnoli) is a non-cryptographic data checksum. zlib's crc32()
/// implements the IEEE polynomial instead, so the two APIs are not aliases.
let castagnoli : FixedArray[UInt32] = FixedArray::makei(256, fn(i) {
  let mut word = i.reinterpret_as_uint()
  for _ in 0..<8 {
    word = if (word & 1U) == 0U { word >> 1 } else { (word >> 1) ^ 0x82f63b78U }
  }
  word
})

///|
fn crc32c(bytes : Bytes, initial : UInt32) -> UInt32 {
  let mut crc = initial ^ 0xffffffffU
  for byte in bytes {
    let index = ((crc ^ byte.to_uint()) & 0xffU).reinterpret_as_int()
    crc = (crc >> 8) ^ castagnoli[index]
  }
  crc ^ 0xffffffffU
}

///|
extern "js" fn bind(
  codec : (String) -> Int32,
  window : (Int32, Int32) -> Int32,
  valid_window : (Int32, Int32) -> Bool,
  finish : (Int32) -> Int32,
  full : (Int32) -> Int32,
  max_flush : (Int32) -> Int32,
  output_flush : (Int32, Int32, Bool, Double) -> Int32,
  next_capacity : (Int32, Bool) -> Int32,
  pump : (Int32, Int32, Double, Bool) -> Pump,
  advance : (Pump, Int32, Int32, Bool, Bool, Bool) -> String,
  castagnoli : (Bytes, UInt32) -> UInt32,
  frame : (Int32) -> Frame,
  start : (Frame) -> Unit,
  complete : (Frame, Int32, Bool) -> Unit,
  reset : (Frame) -> String,
) -> Unit =
  #| (codec, window, validWindow, finish, full, maxFlush, outputFlush, nextCapacity, pump, advance, crc32c,
  #|  frame, start, complete, reset) => {
  #|   globalThis.__nodeMbt.zlibCore = {
  #|     codec, window, validWindow, finish, full, maxFlush, outputFlush, nextCapacity, pump, advance, crc32c,
  #|     frame, start, complete, reset
  #|   };
  #| }

///|
pub fn install() -> Unit {
  install_zip()
  install_batches()
  bind(
    codec,
    window_bits,
    valid_window,
    finish_flag,
    full_flush,
    maximum_flush,
    output_flush,
    next_capacity,
    Pump::new,
    Pump::advance,
    crc32c,
    Frame::new,
    Frame::start,
    Frame::complete,
    Frame::reset,
  )
}
