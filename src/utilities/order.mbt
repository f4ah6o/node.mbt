///|
/// Mulberry32 drives repeatable test queue selection. Each parent has
/// its own state so changes in a nested suite do not perturb its siblings.
/// This deterministic generator is solely for scheduling tests.
priv struct TestDraw {
  mut state : UInt32
}

///|
fn test_draw(seed : Int32) -> TestDraw {
  { state: seed.reinterpret_as_uint(), }
}

///|
fn TestDraw::next(self : TestDraw) -> Double {
  self.state += 0x6d2b79f5U
  let x = self.state
  let a = (x ^ (x >> 15)) * (x | 1U)
  let b = a ^ (a + (a ^ (a >> 7)) * (a | 61U))
  (b ^ (b >> 14)).to_double() / 4294967296.0
}

///|
fn TestDraw::pick(self : TestDraw, count : Int32) -> Int32 {
  if count < 2 {
    0
  } else {
    (self.next() * count.to_double()).to_int()
  }
}

///|
/// Files are assigned to shards in discovery order. The order inside a
/// shard may then be randomized just like the pending children of a test.
fn test_files(
  size : Int32,
  index : Int32,
  total : Int32,
  randomize : Bool,
  seed : Int32,
  emit : (Int32) -> Unit,
) -> Unit {
  if index < 1 || total < index || index > size {
    return
  }
  let pool : Array[Int32] = []
  let mut slot = index - 1
  while slot < size {
    if randomize {
      pool.push(slot)
    } else {
      emit(slot)
    }
    if total >= size - slot {
      break
    }
    slot += total
  }
  if randomize {
    let draw = test_draw(seed)
    while !pool.is_empty() {
      let i = draw.pick(pool.length())
      emit(pool.remove(i))
    }
  }
}

///|
extern "js" fn bind_order(
  create : (Int32) -> TestDraw,
  next : (TestDraw) -> Double,
  pick : (TestDraw, Int32) -> Int32,
  files : (Int32, Int32, Int32, Bool, Int32, (Int32) -> Unit) -> Unit,
) -> Unit =
  #| (testDraw, nextDraw, pick, files) => {
  #|   Object.assign(globalThis.__nodeMbt.testCore, { testDraw, nextDraw, pick, files });
  #| }

///|
fn install_order() -> Unit {
  bind_order(test_draw, TestDraw::next, TestDraw::pick, test_files)
}
