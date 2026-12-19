///|
/// Inspect the public ELF linkage before dlopen can run a constructor.
/// Native add-ons are trusted native code. This checks compatibility and
/// direct engine dependencies, not the behavior of the loaded program.
priv struct Elf {
  bytes : Bytes
  sections : Int32
  count : Int32
}

///|
fn u16(bytes : Bytes, pos : Int32) -> Int32 {
  bytes[pos].to_int() | (bytes[pos + 1].to_int() << 8)
}

///|
fn u32(bytes : Bytes, pos : Int32) -> Int32 {
  u16(bytes, pos) | (u16(bytes, pos + 2) << 16)
}

///|
/// File offsets must fit QuickJS's buffer range.
fn offset(bytes : Bytes, pos : Int32) -> Int32 {
  if u32(bytes, pos + 4) != 0 {
    return -1
  }
  u32(bytes, pos)
}

///|
fn Elf::section(self : Elf, index : Int32) -> Int32 {
  if index < 0 || index >= self.count {
    return -1
  }
  self.sections + index * 64
}

///|
fn Elf::range(self : Elf, header : Int32) -> (Int32, Int32) {
  let bytes = self.bytes
  let start = offset(bytes, header + 24)
  let size = offset(bytes, header + 32)
  if start < 0 || size < 0 || size > bytes.length() - start {
    return (-1, -1)
  }
  (start, start + size)
}

///|
fn ascii_name(bytes : Bytes, pos : Int32, end : Int32) -> String {
  let out = StringBuilder()
  // Long mangled C++ names can be thousands of bytes. Their prefixes are
  // sufficient to distinguish the native engine ABI from the C interface.
  for i in pos..<end {
    if bytes[i] == 0 || i - pos == 256 {
      break
    }
    out.write_char(Int32::unsafe_to_char(bytes[i].to_int()))
  }
  out.to_string()
}

///|
fn inspect_elf(bytes : Bytes) -> String {
  if bytes.length() < 64 {
    return "file too short"
  }
  if u32(bytes, 0) != 0x464c457f {
    return "invalid ELF header"
  }
  if bytes[4] != 2 || bytes[5] != 1 || u16(bytes, 16) != 3 ||
    u16(bytes, 18) != 62 {
    return "expected an ELF64 little-endian x86-64 shared object"
  }
  let sections = offset(bytes, 40)
  let count = u16(bytes, 60)
  if sections < 64 || count == 0 || u16(bytes, 58) != 64 ||
    sections > bytes.length() - 64 * count {
    return "invalid ELF section table"
  }
  let elf = Elf::{ bytes, sections, count }
  let mut registered = false
  for i in 0..<count {
    let header = elf.section(i)
    let kind = u32(bytes, header + 4)
    if kind != 6 && kind != 11 {
      continue
    }
    let stride = if kind == 6 { 16 } else { 24 }
    let (start, end) = elf.range(header)
    let link = elf.section(u32(bytes, header + 40))
    if link < 0 || u32(bytes, link + 4) != 3 || start < 0 ||
      (end - start) % stride != 0 || offset(bytes, header + 56) != stride {
      return "invalid dynamic linkage table"
    }
    let (names, stop) = elf.range(link)
    if names < 0 || names == stop || bytes[stop - 1] != 0 {
      return "invalid dynamic string table"
    }
    for p = start; p < end; p = p + stride {
      if kind == 6 && offset(bytes, p) != 1 {
        continue
      }
      let index = if kind == 6 { offset(bytes, p + 8) } else { u32(bytes, p) }
      if index < 0 || index >= stop - names {
        return "invalid dynamic string offset"
      }
      let name = ascii_name(bytes, names + index, stop)
      if kind == 6 {
        if name.contains("libnode.so") || name.contains("libv8") {
          return "native add-on depends on an unsupported engine library"
        }
      } else if u16(bytes, p + 6) == 0 {
        if name == "napi_module_register" {
          registered = true
        }
        if name == "node_module_register" || name.has_prefix("_ZN2v8") ||
          name.has_prefix("_ZN4node") || name.has_prefix("_ZNK2v8") ||
          name.has_prefix("_ZNK4node") {
          return "native Node.js or V8 ABI is not supported"
        }
      } else if name == "napi_register_module_v1" {
        registered = true
      }
    }
  }
  if registered { "" } else { "missing Node-API registration entry point" }
}
