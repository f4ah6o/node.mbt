///|
extern "js" fn none() -> Value =
  #| () => undefined

///|
extern "js" fn null_value() -> Value =
  #| () => null

///|
extern "js" fn bool_value(value : Bool) -> Value =
  #| value => value

///|
extern "js" fn number_value(value : Double) -> Value =
  #| value => value

///|
extern "js" fn string_value(value : String) -> Value =
  #| value => value

///|
extern "js" fn big_value(ctx : Value, bytes : Bytes, negative : Bool) -> Value =
  #| (ctx, bytes, negative) => ctx.bigint(bytes, negative)

///|
extern "js" fn boxed(value : Value) -> Value =
  #| value => Object(value)

///|
extern "js" fn date_value(value : Double) -> Value =
  #| value => new Date(value)

///|
extern "js" fn regexp_value(
  ctx : Value,
  source : String,
  flags : UInt32,
) -> Value =
  #| (ctx, source, flags) => ctx.regexp(source, flags)

///|
extern "js" fn error_value(ctx : Value, name : String) -> Value =
  #| (ctx, name) => ctx.error(name)

///|
extern "js" fn error_field(x : Value, key : String, value : Value) -> Unit =
  #| (x, key, value) => {
  #|   Object.defineProperty(x, key, { value, writable: true, enumerable: false, configurable: true });
  #| }

///|
extern "js" fn new_record() -> Value =
  #| () => ({})

///|
extern "js" fn new_array(size : UInt32) -> Value =
  #| size => new Array(size >>> 0)

///|
extern "js" fn define_property(x : Value, key : Value, value : Value) -> Unit =
  #| (x, key, value) => {
  #|   if ((typeof key !== 'string' && typeof key !== 'number') || Object.hasOwn(x, key))
  #|     throw new Error('Unable to deserialize cloned data.');
  #|   Object.defineProperty(x, key, { value, writable: true, enumerable: true, configurable: true });
  #| }

///|
extern "js" fn new_collection(map : Bool) -> Value =
  #| map => map ? new Map() : new Set()

///|
extern "js" fn add_entry(map : Value, key : Value, value : Value) -> Unit =
  #| (map, key, value) => { map.set(key, value); }

///|
extern "js" fn add_item(set : Value, value : Value) -> Unit =
  #| (set, value) => { set.add(value); }

///|
extern "js" fn add_reference(ctx : Value, x : Value) -> Value =
  #| (ctx, x) => { ctx.refs.push(x); return x; }

///|
extern "js" fn by_reference(ctx : Value, index : Int32) -> Value =
  #| (ctx, index) => {
  #|   if (index >= ctx.refs.length || ctx.refs[index] === undefined)
  #|     throw new Error('Unable to deserialize cloned data.');
  #|   return ctx.refs[index];
  #| }

///|
extern "js" fn read_string(
  ctx : Value,
  data : Bytes,
  encoding : String,
) -> String =
  #| (ctx, data, encoding) => ctx.readString(data, encoding)

///|
extern "js" fn read_host(ctx : Value) -> Value =
  #| ctx => ctx.readHost()

///|
extern "js" fn read_transfer(ctx : Value, id : UInt32) -> Value =
  #| (ctx, id) => ctx.readTransfer(id >>> 0)

///|
extern "js" fn create_buffer(ctx : Value, bytes : Bytes, max : Int32) -> Value =
  #| (ctx, bytes, max) => ctx.buffer(bytes, max)

///|
extern "js" fn is_array_buffer(ctx : Value, value : Value) -> Bool =
  #| (ctx, value) => ctx.isArrayBuffer(value)

///|
extern "js" fn read_view(
  ctx : Value,
  buffer : Value,
  item : Int32,
  offset : Int32,
  size : Int32,
  flags : UInt32,
) -> Value =
  #| (ctx, buffer, item, offset, size, flags) => ctx.view(buffer, item, offset, size, flags)

///|
fn Reader::text(self : Reader, ctx : Value, tag : Byte) -> String {
  let size = self.count()
  let enc = match tag {
    b'"' => "latin1"
    b'c' if size % 2 == 0 => "utf16le"
    b'S' => "utf8"
    _ => {
      failure(invalid_data)
      ""
    }
  }
  read_string(ctx, self.raw(size), enc)
}

///|
fn Reader::bigint(self : Reader, ctx : Value) -> Value {
  let field = self.uint(invalid_data)
  let size = (field >> 1).reinterpret_as_int()
  big_value(ctx, self.raw(size), (field & 1U) != 0U)
}

///|
fn Reader::fields(self : Reader, ctx : Value, x : Value, end : Byte) -> Unit {
  let mut n = 0U
  while self.peek() != end {
    let key = self.value(ctx)
    let value = self.value(ctx)
    define_property(x, key, value)
    n += 1U
  }
  ignore(self.tag())
  if self.uint(invalid_data) != n {
    failure(invalid_data)
  }
}

///|
fn Reader::array(self : Reader, ctx : Value, dense : Bool) -> Value {
  let size = self.uint(invalid_data)
  // Dense elements take at least one tag each. Check input size before
  // allocating anything based on the claimed number of elements.
  if dense && size > (self.data.length() - self.pos).reinterpret_as_uint() {
    failure(invalid_data)
  }
  let x = add_reference(ctx, new_array(size))
  if dense {
    for i in 0..<size.reinterpret_as_int() {
      if self.peek() == b'-' {
        ignore(self.tag())
      } else {
        define_property(x, number_value(i.to_double()), self.value(ctx))
      }
    }
    self.fields(ctx, x, b'$')
  } else {
    self.fields(ctx, x, b'@')
  }
  if self.uint(invalid_data) != size {
    failure(invalid_data)
  }
  x
}

///|
fn Reader::collection(self : Reader, ctx : Value, map : Bool) -> Value {
  let x = add_reference(ctx, new_collection(map))
  let end = if map { b':' } else { b',' }
  let mut n = 0U
  while self.peek() != end {
    let item = self.value(ctx)
    if map {
      add_entry(x, item, self.value(ctx))
      n += 2U
    } else {
      add_item(x, item)
      n += 1U
    }
  }
  ignore(self.tag())
  if self.uint(invalid_data) != n {
    failure(invalid_data)
  }
  x
}

///|
fn Reader::error(self : Reader, ctx : Value) -> Value {
  let mut tag = self.tag()
  let name = match tag {
    b'E' => "EvalError"
    b'R' => "RangeError"
    b'F' => "ReferenceError"
    b'S' => "SyntaxError"
    b'T' => "TypeError"
    b'U' => "URIError"
    _ => "Error"
  }
  if name != "Error" {
    tag = self.tag()
  }
  let x = add_reference(ctx, error_value(ctx, name))
  if tag == b'm' {
    error_field(x, "message", string_value(self.text(ctx, self.tag())))
    tag = self.tag()
  }
  if tag == b's' {
    error_field(x, "stack", string_value(self.text(ctx, self.tag())))
    tag = self.tag()
  }
  if tag == b'c' {
    error_field(x, "cause", self.value(ctx))
    tag = self.tag()
  }
  if tag != b'.' {
    failure(invalid_data)
  }
  x
}

///|
fn Reader::buffer(self : Reader, ctx : Value, tag : Byte) -> Value {
  if tag == b't' {
    return add_reference(ctx, read_transfer(ctx, self.uint(invalid_data)))
  }
  let size = self.count()
  let max = if tag == b'~' { self.count() } else { -1 }
  if max >= 0 && max < size {
    failure(invalid_data)
  }
  let bytes = self.raw(size)
  add_reference(ctx, create_buffer(ctx, bytes, max))
}

///|
fn Reader::value(self : Reader, ctx : Value) -> Value {
  let mut tag = self.tag()
  while tag == b'?' {
    ignore(self.uint(invalid_data))
    tag = self.tag()
  }
  let x = match tag {
    b'0' => null_value()
    b'_' => none()
    b'T' | b'F' => bool_value(tag == b'T')
    b'I' => {
      let n = self.uint(invalid_data)
      let i = (n >> 1).reinterpret_as_int() ^ -(n & 1U).reinterpret_as_int()
      number_value(i.to_double())
    }
    b'U' => number_value(self.uint(invalid_data).to_double())
    b'N' => number_value(self.double(invalid_data))
    b'Z' => self.bigint(ctx)
    b'"' | b'c' | b'S' => string_value(self.text(ctx, tag))
    b'^' => by_reference(ctx, self.count())
    b'o' => {
      let obj = add_reference(ctx, new_record())
      self.fields(ctx, obj, b'{')
      obj
    }
    b'A' | b'a' => self.array(ctx, tag == b'A')
    b';' | b'\'' => self.collection(ctx, tag == b';')
    b'D' => add_reference(ctx, date_value(self.double(invalid_data)))
    b'R' => {
      let source = self.text(ctx, self.tag())
      let flags = self.uint(invalid_data)
      add_reference(ctx, regexp_value(ctx, source, flags))
    }
    b'y' | b'x' => add_reference(ctx, boxed(bool_value(tag == b'y')))
    b'n' => add_reference(ctx, boxed(number_value(self.double(invalid_data))))
    b's' => add_reference(ctx, boxed(string_value(self.text(ctx, self.tag()))))
    b'z' => add_reference(ctx, boxed(self.bigint(ctx)))
    b'B' | b'~' | b't' => self.buffer(ctx, tag)
    b'\\' => read_host(ctx)
    b'r' => self.error(ctx)
    _ => {
      failure(invalid_data)
      none()
    }
  }
  if (tag == b'^' || tag == b'B' || tag == b'~' || tag == b't') &&
    self.peek() == b'V' &&
    is_array_buffer(ctx, x) {
    ignore(self.tag())
    let item = self.count()
    let offset = self.count()
    let size = self.count()
    let flags = if self.version >= 14 { self.uint(invalid_data) } else { 0U }
    add_reference(ctx, read_view(ctx, x, item, offset, size, flags))
  } else {
    x
  }
}
