///|
/// This range reader runs on a private copy *after* Wasmtime validates the
/// module. JS code only sees copies of the requested custom section bodies.
priv struct Cursor {
  bytes : Bytes
  mut pos : Int32
}

///|
fn Cursor::uint(self : Cursor, end : Int32) -> Int32 {
  let mut answer = 0
  for shift = 0; shift <= 28 && self.pos < end; shift = shift + 7 {
    let byte = self.bytes[self.pos].to_int()
    self.pos += 1
    if shift == 28 && byte >= 8 {
      return -1
    }
    answer = answer | ((byte & 127) << shift)
    if byte < 128 {
      return answer
    }
  }
  -1
}

///|
fn scan(
  bytes : Bytes,
  custom : (Int32, Int32, Int32, Int32) -> Unit,
  export_index : (Int32) -> Unit,
) -> Bool {
  let c = Cursor::{ bytes, pos: 8, }
  let length = bytes.length()
  if length < 8 {
    return false
  }
  while c.pos < length {
    let section = bytes[c.pos]
    c.pos += 1
    let size = c.uint(length)
    if size < 0 || size > length - c.pos {
      return false
    }
    let end = c.pos + size
    if section == 0 {
      let name = c.uint(end)
      if name < 0 || name > end - c.pos {
        return false
      }
      custom(c.pos, name, c.pos + name, end - c.pos - name)
    } else if section == 7 {
      let count = c.uint(end)
      if count < 0 || count > end - c.pos {
        return false
      }
      for _ in 0..<count {
        let name = c.uint(end)
        if name < 0 || name >= end - c.pos {
          return false
        }
        c.pos += name + 1
        let id = c.uint(end)
        if id < 0 {
          return false
        }
        export_index(id)
      }
    }
    c.pos = end
  }
  true
}

///|
fn element_type(name : String) -> Int32 {
  match name {
    "i32" => 0
    "i64" => 1
    "f32" => 2
    "f64" => 3
    "anyfunc" => 5
    "externref" => 6
    _ => -1
  }
}

///|
fn external_name(index : Int32) -> String {
  match index {
    0 => "function"
    1 => "global"
    2 => "table"
    3 => "memory"
    4 => "tag"
    _ => ""
  }
}

///|
fn limit_error(value : Double, minimum : Double, maximum : Double) -> Int32 {
  if !(value >= 0.0) {
    if value < 0.0 {
      1
    } else {
      2
    }
  } else if value > 4294967295.0 {
    2
  } else if value < minimum {
    3
  } else if value >= maximum + 1.0 {
    4
  } else {
    0
  }
}

///|
#external
priv type Value

///|
extern "js" fn to_int(value : Value) -> Value =
  #| value => value | 0

///|
extern "js" fn to_bigint(value : Value) -> Value =
  #| value => BigInt.asIntN(64, value)

///|
extern "js" fn to_float(value : Value) -> Value =
  #| value => Math.fround(value)

///|
extern "js" fn to_double(value : Value) -> Value =
  #| value => +value

///|
fn numeric(kind : Int32, value : Value) -> Value {
  match kind {
    0 => to_int(value)
    1 => to_bigint(value)
    2 => to_float(value)
    3 => to_double(value)
    _ => value
  }
}

///|
extern "js" fn expose(
  scan : (Bytes, (Int32, Int32, Int32, Int32) -> Unit, (Int32) -> Unit) -> Bool,
  threads : (Bytes) -> Int32,
  element : (String) -> Int32,
  kind : (Int32) -> String,
  limit : (Double, Double, Double) -> Int32,
  numeric : (Int32, Value) -> Value,
) -> Unit =
  #| (scan, threads, element, kind, limit, numeric) => {
  #|   globalThis.__nodeMbt.wasm = {scan, threads, element, kind, limit, numeric};
  #| }

///|
pub fn install() -> Unit {
  expose(scan, thread_support, element_type, external_name, limit_error, numeric)
}
