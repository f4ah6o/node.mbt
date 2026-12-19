///|
/// Wire format of Node.js 26's v8.Serializer, version 15. The number and
/// string representations are independent of the JS engine's object layout.
/// Never feed incoming bytes to the QuickJS object or bytecode reader.
priv struct Writer {
  mut data : FixedArray[Byte]
  mut pos : Int32
}

///|
priv struct Reader {
  data : Bytes
  mut pos : Int32
  mut version : Int32
}

///|
extern "js" fn failure(message : String) -> Unit =
  #| message => { throw new Error(message); }

///|
extern "js" fn copy_into(
  dest : FixedArray[Byte],
  src : Bytes,
  offset : Int32,
) -> Unit =
  #| (dest, src, offset) => dest.set(src, offset)

///|
extern "js" fn span(data : Bytes, pos : Int32, size : Int32) -> Bytes =
  #| (data, pos, size) => data.subarray(pos, pos + size)

///|
extern "js" fn as_bytes(data : FixedArray[Byte]) -> Bytes =
  #| data => data

///|
extern "js" fn put_double(
  data : FixedArray[Byte],
  offset : Int32,
  n : Double,
) -> Unit =
  #| (data, offset, n) => new DataView(data.buffer, data.byteOffset + offset, 8).setFloat64(0, n, true)

///|
extern "js" fn get_double(data : Bytes, offset : Int32) -> Double =
  #| (data, offset) => new DataView(data.buffer, data.byteOffset + offset, 8).getFloat64(0, true)

///|
fn writer() -> Writer {
  { data: FixedArray::make(64, 0), pos: 0, }
}

///|
fn reader(data : Bytes) -> Reader {
  { data, pos: 0, version: 0, }
}

///|
fn Writer::reserve(self : Writer, n : Int32) -> Int32 {
  let start = self.pos
  if n < 0 || start > 2147483647 - n {
    failure("Serialization failed due to out of memory.")
  }
  let end = start + n
  if end > self.data.length() {
    let capacity = self.data.length()
    let new_size = if capacity <= 1073741823 && capacity * 2 >= end {
      capacity * 2
    } else {
      end
    }
    let dest = FixedArray::make(new_size, b'\x00')
    copy_into(dest, as_bytes(self.data), 0)
    self.data = dest
  }
  self.pos = end
  start
}

///|
fn Writer::release(self : Writer) -> Bytes {
  let result = span(as_bytes(self.data), 0, self.pos)
  self.pos = 0
  self.data = FixedArray::make(0, 0)
  result
}

///|
fn Writer::tag(self : Writer, tag : Byte) -> Unit {
  let start = self.reserve(1)
  self.data[start] = tag
}

///|
fn Writer::header(self : Writer) -> Unit {
  self.tag(255)
  self.tag(15)
}

///|
fn Writer::uint(self : Writer, n : UInt32) -> Unit {
  let mut v = n
  while v >= 128U {
    self.tag((v | 128U).to_byte())
    v = v >> 7
  }
  self.tag(v.to_byte())
}

///|
/// Shift across the high and low 32-bit words so all 64 bits survive, even
/// when a host's BigInt conversion of unsigned values is inconsistent.
fn Writer::wide(self : Writer, high : UInt32, low : UInt32) -> Unit {
  let mut hi = high
  let mut lo = low
  while hi != 0U {
    self.tag((lo | 128U).to_byte())
    lo = (lo >> 7) | (hi << 25)
    hi = hi >> 7
  }
  self.uint(lo)
}

///|
fn Writer::double(self : Writer, n : Double) -> Unit {
  let start = self.reserve(8)
  put_double(self.data, start, n)
}

///|
fn Writer::raw(self : Writer, data : Bytes) -> Unit {
  let start = self.reserve(data.length())
  copy_into(self.data, data, start)
}

///|
fn Writer::number(self : Writer, n : Double, force_double : Bool) -> Unit {
  let i = n.to_int()
  if !force_double && i.to_double() == n && !(n == 0.0 && 1.0 / n < 0.0) {
    self.tag(b'I')
    self.uint(((i << 1) ^ (i >> 31)).reinterpret_as_uint())
  } else {
    self.tag(b'N')
    self.double(n)
  }
}

///|
fn Writer::string(self : Writer, s : String) -> Unit {
  let length = s.length()
  let mut wide = false
  for i in 0..<length {
    if s[i].to_int() > 255 {
      wide = true
      break
    }
  }
  if wide {
    if length > 1073741823 {
      failure("Serialization failed due to out of memory.")
    }
    let size = length * 2
    let mut v = size
    let mut width = 1
    while v >= 128 {
      width += 1
      v = v >> 7
    }
    if (self.pos + 1 + width) % 2 != 0 {
      self.tag(0)
    }
    self.tag(b'c')
    self.uint(size.reinterpret_as_uint())
    let start = self.reserve(size)
    for i in 0..<length {
      let unit = s[i].to_int()
      self.data[start + 2 * i] = unit.to_byte()
      self.data[start + 2 * i + 1] = (unit >> 8).to_byte()
    }
  } else {
    self.tag(b'"')
    self.uint(length.reinterpret_as_uint())
    let start = self.reserve(length)
    for i in 0..<length {
      self.data[start + i] = s[i].to_byte()
    }
  }
}

///|
let invalid_data = "Unable to deserialize cloned data."

///|
let invalid_version = "Unable to deserialize cloned data due to invalid or unsupported version."

///|
fn Reader::take(self : Reader, size : Int32, message : String) -> Int32 {
  if size < 0 || size > self.data.length() - self.pos {
    failure(message)
  }
  let start = self.pos
  self.pos += size
  start
}

///|
fn Reader::raw(self : Reader, size : Int32) -> Bytes {
  let start = self.take(size, invalid_data)
  span(self.data, start, size)
}

///|
fn Reader::next(self : Reader, message : String) -> Byte {
  let i = self.take(1, message)
  self.data[i]
}

///|
fn Reader::peek(self : Reader) -> Byte {
  let mut i = self.pos
  while i < self.data.length() && self.data[i] == 0 {
    i += 1
  }
  if i == self.data.length() {
    0
  } else {
    self.data[i]
  }
}

///|
fn Reader::tag(self : Reader) -> Byte {
  let mut tag = self.next(invalid_data)
  while tag == 0 {
    tag = self.next(invalid_data)
  }
  tag
}

///|
fn Reader::uint(self : Reader, message : String) -> UInt32 {
  let mut value = 0U
  for shift = 0; shift <= 28; shift = shift + 7 {
    let byte = self.next(message).to_uint()
    if shift == 28 && byte >= 16U {
      failure(message)
    }
    value = value | ((byte & 127U) << shift)
    if byte < 128U {
      return value
    }
  }
  failure(message)
  0U
}

///|
fn Reader::wide(self : Reader) -> (UInt32, UInt32) {
  let message = "ReadUint64() failed"
  let mut high = 0U
  let mut low = 0U
  for shift = 0; shift <= 63; shift = shift + 7 {
    let byte = self.next(message).to_uint()
    if shift == 63 && byte >= 2U {
      failure(message)
    }
    let v = byte & 127U
    if shift < 32 {
      low = low | (v << shift)
      if shift > 25 {
        high = v >> (32 - shift)
      }
    } else {
      high = high | (v << (shift - 32))
    }
    if byte < 128U {
      return (high, low)
    }
  }
  failure(message)
  (0U, 0U)
}

///|
fn Reader::double(self : Reader, message : String) -> Double {
  let offset = self.take(8, message)
  get_double(self.data, offset)
}

///|
fn Reader::header(self : Reader) -> Bool {
  if self.next(invalid_version) != 255 {
    failure(invalid_version)
  }
  let version = self.uint(invalid_version)
  if version < 13U || version > 15U {
    failure(invalid_version)
  }
  self.version = version.reinterpret_as_int()
  true
}

///|
fn Reader::count(self : Reader) -> Int32 {
  let v = self.uint(invalid_data)
  if v > 2147483647U {
    failure(invalid_data)
  }
  v.reinterpret_as_int()
}
