///|
/// Preserve JS value identity in the owning realm. Only the serializer's
/// small set of host-object hooks depends on Node classes or native brands.
#external
priv type Value

///|
extern "js" fn kind(ctx : Value, x : Value) -> String =
  #| (ctx, x) => ctx.kind(x)

///|
extern "js" fn index_of(ctx : Value, x : Value) -> Int32 =
  #| (ctx, x) => ctx.ids.get(x) ?? -1

///|
extern "js" fn remember(ctx : Value, x : Value) -> Unit =
  #| (ctx, x) => { ctx.ids.set(x, ctx.ids.size); }

///|
extern "js" fn to_number(x : Value) -> Double =
  #| x => x

///|
extern "js" fn to_string_value(x : Value) -> String =
  #| x => x

///|
extern "js" fn unbox(x : Value, name : String) -> Value =
  #| (x, name) => globalThis[name].prototype.valueOf.call(x)

///|
extern "js" fn as_boolean(x : Value) -> Bool =
  #| x => Boolean.prototype.valueOf.call(x)

///|
extern "js" fn bigint_hex(x : Value) -> String =
  #| x => BigInt.prototype.toString.call(x, 16)

///|
extern "js" fn own_keys(x : Value) -> FixedArray[String] =
  #| x => Object.keys(x)

///|
extern "js" fn has(x : Value, key : String) -> Bool =
  #| (x, key) => Object.hasOwn(x, key)

///|
extern "js" fn get(x : Value, key : String) -> Value =
  #| (x, key) => x[key]

///|
extern "js" fn has_index(x : Value, index : Int32) -> Bool =
  #| (x, index) => Object.hasOwn(x, index)

///|
extern "js" fn get_index(x : Value, index : Int32) -> Value =
  #| (x, index) => x[index]

///|
extern "js" fn property_index(key : String) -> Double =
  #| key => { const i = key >>> 0; return i < 0xffffffff && String(i) === key ? i : -1; }

///|
extern "js" fn length(x : Value) -> UInt32 =
  #| x => x.length

///|
extern "js" fn array_mode(x : Value, keys : FixedArray[String]) -> Int32 =
  #| (x, keys) => {
  #|   if (x.length > keys.length) return 0;
  #|   let doubles = false, numeric = true;
  #|   for (let i = 0; i < x.length; ++i) {
  #|     if (keys[i] !== String(i)) return 0;
  #|     if (!numeric) continue;
  #|     const d = Object.getOwnPropertyDescriptor(x, keys[i]);
  #|     if (!d || typeof d.value !== 'number') numeric = false;
  #|     else if (!Object.is(d.value, d.value | 0)) doubles = true;
  #|   }
  #|   return numeric && doubles ? 2 : 1;
  #| }

///|
extern "js" fn entries(x : Value, map : Bool) -> FixedArray[Value] =
  #| (x, map) => {
  #|   if (!map) return Array.from(Set.prototype.values.call(x));
  #|   const result = [];
  #|   for (const [key, value] of Map.prototype.entries.call(x)) result.push(key, value);
  #|   return result;
  #| }

///|
extern "js" fn regexp_flags(ctx : Value, x : Value) -> UInt32 =
  #| (ctx, x) => ctx.regexpFlags(x)

///|
extern "js" fn regexp_source(x : Value) -> String =
  #| x => Object.getOwnPropertyDescriptor(RegExp.prototype, 'source').get.call(x)

///|
extern "js" fn write_host(ctx : Value, x : Value) -> Unit =
  #| (ctx, x) => ctx.writeHost(x)

///|
extern "js" fn shared_id(ctx : Value, x : Value) -> UInt32 =
  #| (ctx, x) => ctx.sharedId(x)

///|
extern "js" fn transferred_id(ctx : Value, x : Value) -> Double =
  #| (ctx, x) => ctx.transfer.get(x) ?? -1

///|
extern "js" fn buffer_bytes(ctx : Value, x : Value) -> Bytes =
  #| (ctx, x) => ctx.bufferBytes(x)

///|
extern "js" fn max_length(x : Value) -> Int32 =
  #| x => x.resizable ? x.maxByteLength : -1

///|
extern "js" fn view_info(ctx : Value, x : Value) -> FixedArray[UInt32] =
  #| (ctx, x) => ctx.viewInfo(x)

///|
extern "js" fn view_buffer(ctx : Value, x : Value) -> Value =
  #| (ctx, x) => ctx.viewBuffer(x)

///|
extern "js" fn error_fields(x : Value) -> Value =
  #| x => {
  #|   const result = { name: String(x.name) };
  #|   const message = Object.getOwnPropertyDescriptor(x, 'message');
  #|   const cause = Object.getOwnPropertyDescriptor(x, 'cause');
  #|   if (message && Object.hasOwn(message, 'value')) result.message = String(message.value);
  #|   const stack = x.stack;
  #|   if (typeof stack === 'string') result.stack = stack;
  #|   if (cause && Object.hasOwn(cause, 'value')) result.cause = cause.value;
  #|   return result;
  #| }

///|
fn hex_digit(unit : Int32) -> Int32 {
  if unit <= 57 {
    unit - 48
  } else {
    unit - 87
  }
}

///|
/// The wire stores sign in bit zero, followed by the byte count. Magnitudes
/// occupy whole 64-bit digits, least significant byte first.
fn Writer::bigint(self : Writer, x : Value) -> Unit {
  let s = bigint_hex(x)
  if s == "0" {
    self.uint(0U)
    return
  }
  let negative = s[0].to_int() == 45
  let first = if negative { 1 } else { 0 }
  let size = (s.length() - first + 15) / 16 * 8
  let flag = if negative { 1 } else { 0 }
  self.uint((size * 2 + flag).reinterpret_as_uint())
  let start = self.reserve(size)
  for i in 0..<size {
    let index = s.length() - 1 - i * 2
    if index < first {
      break
    }
    let low = hex_digit(s[index].to_int())
    let high = if index > first { hex_digit(s[index - 1].to_int()) } else { 0 }
    self.data[start + i] = (low | (high << 4)).to_byte()
  }
}

///|
fn Writer::fields(
  self : Writer,
  ctx : Value,
  x : Value,
  keys : FixedArray[String],
  from : Int32,
  end : Byte,
) -> Unit {
  let mut written = 0U
  for i = from; i < keys.length(); i = i + 1 {
    let key = keys[i]
    if !has(x, key) {
      continue
    }
    let index = property_index(key)
    if index < 0.0 {
      self.string(key)
    } else {
      self.number(index, false)
    }
    self.value(ctx, get(x, key))
    written += 1U
  }
  self.tag(end)
  self.uint(written)
}

///|
fn Writer::array(self : Writer, ctx : Value, x : Value) -> Unit {
  let size = length(x)
  let keys = own_keys(x)
  let mode = array_mode(x, keys)
  if mode == 0 {
    self.tag(b'a')
    self.uint(size)
    self.fields(ctx, x, keys, 0, b'@')
  } else {
    self.tag(b'A')
    self.uint(size)
    let n = size.reinterpret_as_int()
    for i in 0..<n {
      if !has_index(x, i) {
        self.tag(b'-')
      } else if mode == 2 {
        self.number(to_number(get_index(x, i)), true)
      } else {
        self.value(ctx, get_index(x, i))
      }
    }
    self.fields(ctx, x, keys, n, b'$')
  }
  self.uint(size)
}

///|
fn Writer::error(self : Writer, ctx : Value, x : Value) -> Unit {
  self.tag(b'r')
  let fields = error_fields(x)
  match to_string_value(get(fields, "name")) {
    "EvalError" => self.tag(b'E')
    "RangeError" => self.tag(b'R')
    "ReferenceError" => self.tag(b'F')
    "SyntaxError" => self.tag(b'S')
    "TypeError" => self.tag(b'T')
    "URIError" => self.tag(b'U')
    _ => ()
  }
  if has(fields, "message") {
    self.tag(b'm')
    self.string(to_string_value(get(fields, "message")))
  }
  if has(fields, "stack") {
    self.tag(b's')
    self.string(to_string_value(get(fields, "stack")))
  }
  if has(fields, "cause") {
    self.tag(b'c')
    self.value(ctx, get(fields, "cause"))
  }
  self.tag(b'.')
}

///|
fn Writer::buffer(self : Writer, ctx : Value, x : Value) -> Unit {
  let id = transferred_id(ctx, x)
  if id >= 0.0 {
    self.tag(b't')
    self.uint(id.to_uint())
    return
  }
  let bytes = buffer_bytes(ctx, x)
  let maximum = max_length(x)
  self.tag(if maximum < 0 { b'B' } else { b'~' })
  self.uint(bytes.length().reinterpret_as_uint())
  if maximum >= 0 {
    self.uint(maximum.reinterpret_as_uint())
  }
  self.raw(bytes)
}

///|
fn Writer::value(self : Writer, ctx : Value, x : Value) -> Unit {
  let name = kind(ctx, x)
  match name {
    "null" => self.tag(b'0')
    "undefined" => self.tag(b'_')
    "boolean" => self.tag(if as_boolean(x) { b'T' } else { b'F' })
    "number" => self.number(to_number(x), false)
    "string" => self.string(to_string_value(x))
    "bigint" => {
      self.tag(b'Z')
      self.bigint(x)
    }
    _ => {
      let previous = index_of(ctx, x)
      if previous >= 0 {
        self.tag(b'^')
        self.uint(previous.reinterpret_as_uint())
        return
      }
      // A standard view is a suffix of the backing buffer's first value or
      // reference. It takes its own reference number after the buffer.
      if name == "View" {
        self.value(ctx, view_buffer(ctx, x))
      }
      remember(ctx, x)
      match name {
        "Array" => self.array(ctx, x)
        "Date" => {
          self.tag(b'D')
          self.double(to_number(unbox(x, name)))
        }
        "RegExp" => {
          self.tag(b'R')
          self.string(regexp_source(x))
          self.uint(regexp_flags(ctx, x))
        }
        "Map" | "Set" => {
          let map = name == "Map"
          self.tag(if map { b';' } else { b'\'' })
          let items = entries(x, map)
          for item in items {
            self.value(ctx, item)
          }
          self.tag(if map { b':' } else { b',' })
          self.uint(items.length().reinterpret_as_uint())
        }
        "Number" => {
          self.tag(b'n')
          self.double(to_number(unbox(x, name)))
        }
        "Boolean" => self.tag(if as_boolean(x) { b'y' } else { b'x' })
        "String" => {
          self.tag(b's')
          self.string(to_string_value(unbox(x, name)))
        }
        "BigInt" => {
          self.tag(b'z')
          self.bigint(x)
        }
        "Error" => self.error(ctx, x)
        "ArrayBuffer" => self.buffer(ctx, x)
        "SharedArrayBuffer" => {
          self.tag(b'u')
          self.uint(shared_id(ctx, x))
        }
        "Host" => {
          self.tag(b'\\')
          write_host(ctx, x)
        }
        "View" => {
          self.tag(b'V')
          let info = view_info(ctx, x)
          for item in info {
            self.uint(item)
          }
        }
        _ => {
          self.tag(b'o')
          self.fields(ctx, x, own_keys(x), 0, b'{')
        }
      }
    }
  }
}
