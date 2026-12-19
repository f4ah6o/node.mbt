///|
/// Compression iterators collect output from one input batch, yielding after
/// 64 KiB even when the source was just one small compressed chunk. The next
/// native call can only produce the remainder of its current output slab.
priv struct CodecBatch {
  width : Int32
  mut offset : Int32
  mut pending : Int32
  mut finalized : Bool
}

///|
fn CodecBatch::new(width : Int32) -> CodecBatch {
  { width, offset: 0, pending: 0, finalized: false, }
}

///|
fn CodecBatch::available(self : CodecBatch) -> Int32 {
  self.width - self.offset
}

///|
fn CodecBatch::accept(self : CodecBatch, size : Int32) -> Bool {
  self.offset += size
  if self.offset == self.width {
    self.offset = 0
  }
  self.pending += size
  self.pending >= 65536
}

///|
fn CodecBatch::drain(self : CodecBatch) -> Unit {
  self.pending = 0
}

///|
/// An ordinary async source may finish without an explicit null batch.
/// If the upstream already sent the flush marker, never finish a second time.
fn CodecBatch::begin(self : CodecBatch, finish : Bool) -> Bool {
  if self.finalized {
    return false
  }
  self.finalized = finish
  true
}

///|
extern "js" fn bind_batches(
  create : (Int32) -> CodecBatch,
  available : (CodecBatch) -> Int32,
  accept : (CodecBatch, Int32) -> Bool,
  drain : (CodecBatch) -> Unit,
  begin : (CodecBatch, Bool) -> Bool,
) -> Unit =
  #| (create, available, accept, drain, begin) => {
  #|   globalThis.__nodeMbt.zlibBatches = { create, available, accept, drain, begin };
  #| }

///|
fn install_batches() -> Unit {
  bind_batches(
    CodecBatch::new,
    CodecBatch::available,
    CodecBatch::accept,
    CodecBatch::drain,
    CodecBatch::begin,
  )
}
