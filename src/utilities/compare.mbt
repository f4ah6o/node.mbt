///|
/// Keep JS identity, cycles, symbol keys, and object prototypes intact across
/// the bridge. Values are only held for the duration of a comparison.
#external
priv type JSValue

///|
extern "js" fn same(a : JSValue, b : JSValue) -> Bool =
  #| (a, b) => Object.is(a, b)

///|
extern "js" fn loose(a : JSValue, b : JSValue) -> Bool =
  #| (a, b) => a == b

///|
extern "js" fn is_object(a : JSValue) -> Bool =
  #| a => a !== null && typeof a === 'object'

///|
extern "js" fn same_prototype(a : JSValue, b : JSValue) -> Bool =
  #| (a, b) => Object.getPrototypeOf(a) === Object.getPrototypeOf(b)

///|
extern "js" fn tag(a : JSValue) -> String =
  #| a => Object.prototype.toString.call(a).slice(8, -1)

///|
extern "js" fn unbox(a : JSValue, kind : String) -> JSValue =
  #| (a, kind) => globalThis[kind].prototype.valueOf.call(a)

///|
extern "js" fn regex_equal(a : JSValue, b : JSValue) -> Bool =
  #| (a, b) => a.source === b.source && a.flags === b.flags && a.lastIndex === b.lastIndex

///|
extern "js" fn key_reader() -> (JSValue, Bool, Bool) -> FixedArray[JSValue] =
  #| () => {
  #|   const viewKeys = globalThis.__nodeMbt?.host?.viewKeys;
  #|   return (a, symbols, skipIndices) => {
  #|     if (skipIndices && viewKeys && ArrayBuffer.isView(a)) {
  #|       const properties = viewKeys(a, symbols, true);
  #|       if (properties !== undefined) return properties;
  #|     }
  #|     const keys = symbols ? Reflect.ownKeys(a) : Object.keys(a);
  #|     return keys.filter(k =>
  #|       !(skipIndices && typeof k === 'string' && (k >>> 0) < 4294967295 && String(k >>> 0) === k)
  #|       && Object.prototype.propertyIsEnumerable.call(a, k));
  #|   };
  #| }

///|
let own_keys : (JSValue, Bool, Bool) -> FixedArray[JSValue] = key_reader()

///|
extern "js" fn view_equal_reader() -> (FixedArray[Byte], FixedArray[Byte]) -> Bool =
  #| () => {
  #|   const compare = globalThis.__nodeMbt?.host?.compareByteViews;
  #|   return (a, b) => compare ? compare(a, b) === 0 : a.every((x, i) => x === b[i]);
  #| }

///|
let view_equal : (FixedArray[Byte], FixedArray[Byte]) -> Bool = view_equal_reader()

///|
extern "js" fn enumerable(a : JSValue, key : JSValue) -> Bool =
  #| (a, key) => Object.prototype.propertyIsEnumerable.call(a, key)

///|
extern "js" fn value_for(a : JSValue, key : JSValue) -> JSValue =
  #| (a, key) => a[key]

///|
extern "js" fn field(a : JSValue, key : String) -> JSValue =
  #| (a, key) => a[key]

///|
extern "js" fn has_field(a : JSValue, key : String) -> Bool =
  #| (a, key) => Object.prototype.hasOwnProperty.call(a, key)

///|
extern "js" fn as_list(a : JSValue) -> FixedArray[JSValue] =
  #| a => a

///|
extern "js" fn array_indices(a : JSValue) -> FixedArray[JSValue] =
  #| a => Object.getOwnPropertyNames(a).filter(k => (k >>> 0) < 4294967295 && String(k >>> 0) === k)

///|
extern "js" fn map_entries(a : JSValue) -> FixedArray[FixedArray[JSValue]] =
  #| a => Array.from(a.entries())

///|
extern "js" fn is_buffer_view(a : JSValue) -> Bool =
  #| a => ArrayBuffer.isView(a)

///|
extern "js" fn buffer_bytes(a : JSValue) -> FixedArray[Byte] =
  #| a => ArrayBuffer.isView(a) ? new Uint8Array(a.buffer, a.byteOffset, a.byteLength) : new Uint8Array(a)

///|
priv struct Comparison {
  strict : Bool
  partial : Bool
  prototypes : Bool
  classify : (JSValue) -> String
  key_equal : (JSValue, JSValue) -> Bool
  active : Array[(JSValue, JSValue)]
}

///|
fn deep_equal(
  actual : JSValue,
  expected : JSValue,
  strict : Bool,
  partial : Bool,
  prototypes : Bool,
  classify : (JSValue) -> String,
  key_equal : (JSValue, JSValue) -> Bool,
) -> Bool {
  let comparison : Comparison = {
    strict,
    partial,
    prototypes,
    classify,
    key_equal,
    active: [],
  }
  comparison.compare(actual, expected)
}

///|
fn Comparison::compare(
  self : Comparison,
  actual : JSValue,
  expected : JSValue,
) -> Bool {
  if same(actual, expected) {
    return true
  }
  if !is_object(actual) || !is_object(expected) {
    return !self.strict &&
      !is_object(actual) &&
      !is_object(expected) &&
      loose(actual, expected)
  }
  if self.prototypes && !same_prototype(actual, expected) {
    return false
  }
  let kind = (self.classify)(actual)
  let other = (self.classify)(expected)
  if kind != other || tag(actual) != tag(expected) {
    return false
  }
  // Shared references need not have the same identity after traversal, but a
  // back edge must refer to the paired ancestor, not just any visited object.
  for (left, right) in self.active {
    if same(actual, left) || same(expected, right) {
      return same(actual, left) && same(expected, right)
    }
  }
  self.active.push((actual, expected))
  defer ignore(self.active.pop())
  let mut skip_indices = false
  match kind {
    "Promise" | "WeakMap" | "WeakSet" => return false
    "KeyObject" => if !(self.key_equal)(actual, expected) { return false }
    "Date" | "Number" | "String" | "Boolean" | "BigInt" | "Symbol" =>
      if !same(unbox(actual, kind), unbox(expected, kind)) {
        return false
      }
    "RegExp" => if !regex_equal(actual, expected) { return false }
    "URL" =>
      if !same(field(actual, "href"), field(expected, "href")) {
        return false
      }
    "Error" =>
      for name in ["name", "message", "cause", "errors"] {
        if (name == "cause" || name == "errors") &&
          has_field(actual, name) != has_field(expected, name) &&
          (!self.partial || has_field(expected, name)) {
          return false
        }
        if (!self.partial || name == "name" || has_field(expected, name)) &&
          !self.compare(field(actual, name), field(expected, name)) {
          return false
        }
      }
    "Map" | "Set" =>
      if !self.compare_collection(actual, expected, kind == "Map") {
        return false
      }
    "Array" => {
      if !self.compare_array(actual, expected) {
        return false
      }
      skip_indices = true
    }
    "Float16Array" | "Float32Array" | "Float64Array" if !self.strict => {
      // Loose floating-point comparisons use numeric equality (including
      // +0 == -0 and NaN != NaN), not equality of the stored bit patterns.
      let left = as_list(actual)
      let right = as_list(expected)
      if left.length() != right.length() {
        return false
      }
      for i = 0; i < left.length(); i = i + 1 {
        if !loose(left[i], right[i]) {
          return false
        }
      }
      skip_indices = true
    }
    _ if kind == "ArrayBuffer" ||
      kind == "SharedArrayBuffer" ||
      is_buffer_view(actual) => {
      if !compare_bytes(
          buffer_bytes(actual),
          buffer_bytes(expected),
          self.partial,
        ) {
        return false
      }
      skip_indices = true
    }
    _ => ()
  }
  let right_keys = own_keys(expected, self.strict, skip_indices)
  if !self.partial &&
    own_keys(actual, self.strict, skip_indices).length() != right_keys.length() {
    return false
  }
  for key in right_keys {
    if !enumerable(actual, key) ||
      !self.compare(value_for(actual, key), value_for(expected, key)) {
      return false
    }
  }
  true
}

///|
fn Comparison::compare_array(
  self : Comparison,
  actual : JSValue,
  expected : JSValue,
) -> Bool {
  let left_size = as_list(actual).length()
  let right_size = as_list(expected).length()
  if left_size < right_size || (!self.partial && left_size != right_size) {
    return false
  }
  // Sparse arrays may have billions of holes. Their own indices are already
  // enumerated in numeric order. Match present elements as a subsequence in
  // partial mode and require exact index identity otherwise.
  let left = array_indices(actual)
  let right = array_indices(expected)
  if left.length() < right.length() ||
    (!self.partial && left.length() != right.length()) {
    return false
  }
  let mut index = 0
  for key in right {
    let item = value_for(expected, key)
    while index < left.length() {
      if (self.partial || same(left[index], key)) &&
        self.compare(value_for(actual, left[index]), item) {
        break
      }
      if !self.partial {
        return false
      }
      index += 1
    }
    if index == left.length() {
      return false
    }
    index += 1
  }
  true
}

///|
fn Comparison::compare_collection(
  self : Comparison,
  actual : JSValue,
  expected : JSValue,
  keyed : Bool,
) -> Bool {
  let left = map_entries(actual)
  let right = map_entries(expected)
  if left.length() < right.length() ||
    (!self.partial && left.length() != right.length()) {
    return false
  }
  let used = FixedArray::make(left.length(), false)
  for pair in right {
    let mut found = false
    for i = 0; i < left.length(); i = i + 1 {
      if !used[i] &&
        self.compare(left[i][0], pair[0]) &&
        (!keyed || self.compare(left[i][1], pair[1])) {
        used[i] = true
        found = true
        break
      }
    }
    if !found {
      return false
    }
  }
  true
}

///|
fn compare_bytes(
  actual : FixedArray[Byte],
  expected : FixedArray[Byte],
  partial : Bool,
) -> Bool {
  if actual.length() < expected.length() ||
    (!partial && actual.length() != expected.length()) {
    return false
  }
  if actual.length() == expected.length() && actual.length() >= 1024 {
    return view_equal(actual, expected)
  }
  let mut index = 0
  for b in expected {
    while partial && index < actual.length() && actual[index] != b {
      index += 1
    }
    if index == actual.length() || actual[index] != b {
      return false
    }
    index += 1
  }
  true
}
