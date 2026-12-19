///|
/// Only handles enter the MoonBit registry. JS closures stay in the realm
/// that owns the loader. Each resolve/load snapshots the active chain so a
/// hook can safely register or remove a hook during the same request.
priv struct HookBook {
  mut serial : Int32
  masks : Map[Int32, Int32]
}

///|
fn HookBook::new() -> HookBook {
  { serial: 0, masks: {}, }
}

///|
fn HookBook::add(self : HookBook, mask : Int32) -> Int32 {
  self.serial += 1
  if mask != 0 {
    self.masks[self.serial] = mask
  }
  self.serial
}

///|
fn HookBook::chain(self : HookBook, phase : Int32) -> Array[Int32] {
  let ids = []
  for id, mask in self.masks {
    if (mask & phase) != 0 {
      ids.push(id)
    }
  }
  ids
}

///|
extern "js" fn expose_hooks(
  add : (Int32) -> Int32,
  remove : (Int32) -> Unit,
  chain : (Int32) -> FixedArray[Int32],
) -> Unit =
  #| (add, remove, chain) => { globalThis.__nodeMbt.hookBook = {add, remove, chain} }

///|
fn install_hooks() -> Unit {
  let book = HookBook::new()
  expose_hooks(mask => book.add(mask), id => book.masks.remove(id), phase => {
    FixedArray::from_array(book.chain(phase))
  })
}

///|
test "load chains and resolve chains are independent snapshots" {
  let book = HookBook::new()
  let a = book.add(1)
  let b = book.add(3)
  let c = book.add(2)
  let original = book.chain(2)
  book.masks.remove(b)
  book.masks.remove(b)
  assert_eq(original, [b, c])
  assert_eq(book.chain(1), [a])
  assert_eq(book.chain(2), [c])
}
