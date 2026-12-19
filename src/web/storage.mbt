///|
/// Quotas cover both keys and values. Node stores them as UTF-16 BLOBs.
/// Count code units until the comparison so large inputs cannot overflow.
const STORAGE_QUOTA_BYTES : Int32 = 10 * 1024 * 1024

///|
priv struct SessionStore {
  values : Map[String, String]
  capacity : Int32
  mut used : Int32
  mut ordered : Array[String]?
}

///|
fn SessionStore::new(
  capacity~ : Int32 = STORAGE_QUOTA_BYTES / 2,
) -> SessionStore {
  { values: {}, capacity, used: 0, ordered: None }
}

///|
/// A failed replacement must not affect either the old value or its quota.
fn SessionStore::put(
  self : SessionStore,
  key : String,
  value : String,
) -> Bool {
  let old = self.values.get(key)
  let retained = match old {
    Some(previous) => self.used - key.length() - previous.length()
    None => self.used
  }
  let remaining = self.capacity - retained
  if key.length() > remaining || value.length() > remaining - key.length() {
    return false
  }
  if old is None {
    self.ordered = None
  }
  self.values[key] = value
  self.used = retained + key.length() + value.length()
  true
}

///|
fn SessionStore::delete(self : SessionStore, key : String) -> Unit {
  if self.values.get(key) is Some(value) {
    self.values.remove(key)
    self.used -= key.length() + value.length()
    self.ordered = None
  }
}

///|
/// SQLite's index order compares raw bytes. Match its UTF-16LE ordering
/// for both key(index) and property enumeration in a session.
fn compare_storage_keys(left : String, right : String) -> Int32 {
  let a = left.length()
  let b = right.length()
  for i = 0; i < a && i < b; i = i + 1 {
    let l = left[i].to_int()
    let r = right[i].to_int()
    if l != r {
      let low = (l & 255) - (r & 255)
      return if low == 0 { (l >> 8) - (r >> 8) } else { low }
    }
  }
  a - b
}

///|
fn SessionStore::keys(self : SessionStore) -> Array[String] {
  if self.ordered is Some(keys) {
    return keys
  }
  let names = self.values.keys().collect()
  names.sort_by(compare_storage_keys)
  self.ordered = Some(names)
  names
}

///|
extern "js" fn bind_storage(
  make : () -> SessionStore,
  count : (SessionStore) -> Int32,
  get : (SessionStore, String, (String) -> Unit) -> Unit,
  put : (SessionStore, String, String) -> Bool,
  remove : (SessionStore, String) -> Unit,
  keys : (SessionStore, Int32, (String) -> Unit) -> Unit,
  quota : Int32,
) -> Unit =
  #| (make, count, get, put, remove, keys, quota) => {
  #|   globalThis.__nodeMbt.webCore.storage = { make, count, get, put, remove, keys, quota };
  #| }

///|
fn install_storage() -> Unit {
  bind_storage(
    () => SessionStore::new(),
    store => store.values.length(),
    (store, key, emit) => {
      if store.values.get(key) is Some(value) {
        emit(value)
      }
    },
    SessionStore::put,
    SessionStore::delete,
    (store, index, emit) => {
      let keys = store.keys()
      if index < 0 {
        for key in keys {
          emit(key)
        }
      } else if index < keys.length() {
        emit(keys[index])
      }
    },
    STORAGE_QUOTA_BYTES,
  )
}
