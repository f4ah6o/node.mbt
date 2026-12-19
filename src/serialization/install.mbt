///|
extern "js" fn pair(hi : UInt32, lo : UInt32) -> Value =
  #| (hi, lo) => [hi >>> 0, lo >>> 0]

///|
extern "js" fn expose(
  writer : () -> Writer,
  write_header : (Writer) -> Unit,
  write_value : (Writer, Value, Value) -> Unit,
  write_uint : (Writer, UInt32) -> Unit,
  write_wide : (Writer, UInt32, UInt32) -> Unit,
  write_double : (Writer, Double) -> Unit,
  write_raw : (Writer, Bytes) -> Unit,
  release : (Writer) -> Bytes,
  reader : (Bytes) -> Reader,
  read_header : (Reader) -> Bool,
  version : (Reader) -> Int32,
  read_value : (Reader, Value) -> Value,
  read_uint : (Reader) -> UInt32,
  read_wide : (Reader) -> Value,
  read_double : (Reader) -> Double,
  read_raw : (Reader, Int32) -> Int32,
) -> Unit =
  #| (writer, writeHeader, writeValue, writeUint, writeWide, writeDouble, writeRaw, release,
  #|  reader, readHeader, version, readValue, readUint, readWide, readDouble, readRaw) => {
  #|    globalThis.__nodeMbt.serialization = {
  #|      writer, writeHeader, writeValue, writeUint, writeWide, writeDouble, writeRaw, release,
  #|      reader, readHeader, version, readValue, readUint, readWide, readDouble, readRaw
  #|    };
  #| }

///|
pub fn install() -> Unit {
  expose(
    writer,
    Writer::header,
    Writer::value,
    Writer::uint,
    Writer::wide,
    Writer::double,
    Writer::raw,
    Writer::release,
    reader,
    Reader::header,
    reader => reader.version,
    Reader::value,
    reader => reader.uint("ReadUint32() failed"),
    reader => {
      let (hi, lo) = reader.wide()
      pair(hi, lo)
    },
    reader => reader.double("ReadDouble() failed"),
    (reader, count) => reader.take(count, "ReadRawBytes() failed"),
  )
}
