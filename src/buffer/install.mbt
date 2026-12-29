///|
#external
priv type Pair

///|
extern "js" fn pair(a : Int32, b : Int32) -> Pair =
  #| (a, b) => [a, b]

///|
extern "js" fn decoded(a : String, b : Int32) -> Pair =
  #| (a, b) => [a, b]

///|
extern "js" fn expose(
  encoding : (String) -> String,
  byte_length : (String, String) -> Int32,
  write : (String, FixedArray[Byte], String) -> Int32,
  read : (Bytes, String) -> String,
  utf8_into : (String, FixedArray[Byte]) -> Pair,
  utf8_length : (Bytes) -> Int32,
  valid_utf8 : (Bytes) -> Bool,
  web_encoding : (String) -> String,
  web_read : (Bytes, String, Bool, Bool) -> Pair,
  web_codec : (String) -> String,
  web_index : (String, (String) -> String) -> String,
  single_read : (Bytes, String, Bool) -> Pair,
  trailing : (Bytes, String) -> Pair,
  compare : (Bytes, Bytes) -> Int32,
  find : (Bytes, Bytes, Int32, Int32, Bool, Bool, Bool) -> Int32,
  swap : (FixedArray[Byte], Int32) -> Unit,
  read_int : (Bytes, Int32, Int32, Bool, Bool) -> Double,
  write_int : (FixedArray[Byte], Int32, Int32, Bool, Double) -> Int32,
  aligned_offset : (Int32, Int32, Int32) -> Int32,
) -> Unit =
  #| (encoding, byteLength, write, read, utf8Into, utf8Length, validUtf8, webEncoding, webRead,
  #|  webCodec, webIndex, singleRead, trailing, compare, find, swap, readInt, writeInt, alignedOffset) => {
  #|   globalThis.__nodeMbt.bytes = { encoding, byteLength, write, read,
  #|     utf8Into, utf8Length, validUtf8, webEncoding, webRead, webCodec, webIndex, singleRead,
  #|     trailing, compare, find, swap, readInt, writeInt, alignedOffset };
  #| }

///|
pub fn install() -> Unit {
  expose(
    encoding,
    byte_length,
    write,
    read,
    (text, output) => {
      let (read, written) = utf8_into(text, output)
      pair(read, written)
    },
    utf8_length,
    data => utf8_read(data, false, true, render=false).1 == 0,
    web_label,
    (bytes, enc, stream, fatal) => {
      let (text, pending) = web_read(bytes, enc, stream, fatal)
      decoded(text, pending)
    },
    web_codec,
    web_index,
    (bytes, index, fatal) => {
      let (text, pending) = single_byte_read(bytes, index, fatal)
      decoded(text, pending)
    },
    (bytes, enc) => {
      let (pending, total) = trailing(bytes, enc)
      pair(pending, total)
    },
    compare,
    find,
    swap,
    read_int,
    write_int,
    aligned_offset,
  )
}
