///|
/// RFC 8336 origin advertisements are advisory. Keep each session's ordered
/// set separate from URL routing, certificate verification and connection pools.
priv struct Origins {
  limit : Double
  entries : Map[String, Bool]
}

///|
fn Origins::new(initial : String, limit : Double) -> Origins {
  let pool = { limit, entries: {}, }
  if initial != "" {
    pool.entries[initial] = true
  }
  pool
}

///|
fn Origins::merge(self : Origins, frame : FixedArray[String]) -> Bool {
  let additions : Map[String, Bool] = Map([])
  for origin in frame {
    if !self.entries.contains(origin) {
      additions[origin] = true
      if (self.entries.length() + additions.length()).to_double() > self.limit {
        return false
      }
    }
  }
  for name, _ in additions {
    self.entries[name] = true
  }
  true
}

///|
fn Origins::snapshot(self : Origins) -> FixedArray[String] {
  FixedArray::from_array(self.entries.keys().collect())
}

///|
fn Origins::forget(self : Origins, origin : String) -> Unit {
  self.entries.remove(origin)
}

///|
extern "js" fn register_origins(
  create : (String, Double) -> Origins,
  merge : (Origins, FixedArray[String]) -> Bool,
  snapshot : (Origins) -> FixedArray[String],
  forget : (Origins, String) -> Unit,
) -> Unit =
  #| (newOrigins, mergeOrigins, originSnapshot, forgetOrigin) => {
  #|   Object.assign(globalThis.__nodeMbt.http2Codec, {
  #|     newOrigins, mergeOrigins, originSnapshot, forgetOrigin
  #|   });
  #| }
