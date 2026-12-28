///|
test "synchronous adapters retry partial operations with the whole remainder" {
  let read = new_transfer(true, false, 0, false, synchronous=true)
  assert_eq(read.step(0, false, false), "fstat")
  assert_eq(read.step(524300, false, false), "read")
  assert_eq(read.amount, 524300)
  assert_eq(read.step(4, false, false), "read")
  assert_eq(read.amount, 524296)
  assert_eq(read.step(0, false, false), "done")
  let pipe = new_transfer(true, false, 0, false, synchronous=true)
  assert_eq(pipe.step(0, false, false), "fstat")
  assert_eq(pipe.step(0, false, false), "read")
  assert_eq(pipe.amount, 8192)
  let write = new_transfer(false, false, 524310, false, synchronous=true)
  assert_eq(write.step(0, false, false), "write")
  assert_eq(write.amount, 524310)
  assert_eq(write.step(13, false, false), "write")
  assert_eq(write.amount, 524297)
}

///|
test "read closes only after last partial read" {
  let state = new_transfer(true, true, 0, false)
  assert_eq(state.step(0, false, false), "open")
  assert_eq(state.step(0, false, false), "fstat")
  assert_eq(state.step(524291, false, false), "read")
  assert_eq(state.amount, 524288)
  assert_eq(state.step(131072, false, false), "read")
  assert_eq(state.amount, 393219)
  assert_eq(state.step(393219, false, false), "close")
  assert_eq(state.step(0, false, false), "done")
}

///|
test "reads from a borrowed fd honour EOF even if size is unknown" {
  let state = new_transfer(true, false, 0, false)
  assert_eq(state.step(0, false, false), "fstat")
  assert_eq(state.step(0, false, false), "read")
  assert_eq(state.amount, 65536)
  assert_eq(state.step(1, false, false), "read")
  assert_eq(state.step(0, false, false), "done")
}

///|
test "a borrowed regular file can be positioned before a short tail" {
  let state = new_transfer(true, false, 0, false)
  assert_eq(state.step(0, false, false), "fstat")
  assert_eq(state.step(23, false, false), "read")
  assert_eq(state.step(8, false, false), "done")
  assert_eq(state.position, 8)
}

///|
test "a borrowed callback retries a short tail until EOF" {
  let state = new_transfer(true, false, 0, false)
  state.bound_read(-1, true)
  assert_eq(state.step(0, false, false), "fstat")
  assert_eq(state.step(23, false, false), "read")
  assert_eq(state.step(8, false, false), "read")
  assert_eq(state.position, 8)
  assert_eq(state.amount, 15)
  assert_eq(state.step(0, false, false), "done")
}

///|
test "partial writes continue at the next byte and flush once" {
  let state = new_transfer(false, true, 5, true)
  assert_eq(state.step(0, false, false), "open")
  assert_eq(state.step(0, false, false), "write")
  assert_eq(state.step(2, false, false), "write")
  assert_eq(state.position, 2)
  assert_eq(state.amount, 3)
  assert_eq(state.step(3, false, false), "fsync")
  assert_eq(state.step(0, false, false), "close")
  assert_eq(state.step(0, false, false), "done")
}

///|
test "failure at open must not close an invalid descriptor" {
  let state = new_transfer(true, true, 0, false)
  assert_eq(state.step(0, false, false), "open")
  assert_eq(state.step(0, true, false), "done")
}

///|
test "failure or abort after opening closes exactly once" {
  let read = new_transfer(true, true, 0, false)
  assert_eq(read.step(0, false, false), "open")
  assert_eq(read.step(0, false, false), "fstat")
  assert_eq(read.step(0, true, false), "close")
  assert_eq(read.step(0, true, false), "done")
  let write = new_transfer(false, true, 4, false)
  assert_eq(write.step(0, false, false), "open")
  assert_eq(write.step(0, false, true), "abort")
  assert_eq(write.step(0, true, true), "close")
  assert_eq(write.step(0, true, true), "done")
}

///|
test "a final write completes before a late abort and still flushes" {
  let fd = new_transfer(false, false, 524289, true, callback_writer=true)
  assert_eq(fd.step(0, false, false), "write")
  assert_eq(fd.amount, 524289)
  assert_eq(fd.step(524289, false, true), "fsync")
  assert_eq(fd.step(0, false, true), "done")
  let handle = new_transfer(false, false, 524289, false)
  assert_eq(handle.step(0, false, false), "write")
  assert_eq(handle.amount, 524288)
  assert_eq(handle.step(524288, false, true), "abort")
  assert_eq(handle.step(0, true, false), "done")
}

///|
test "callback writers submit empty writes and retry a short zero result" {
  let empty = new_transfer(false, true, 0, true, callback_writer=true)
  assert_eq(empty.step(0, false, false), "open")
  assert_eq(empty.step(0, false, false), "measure")
  assert_eq(empty.step(0, false, false), "write")
  assert_eq(empty.amount, 0)
  assert_eq(empty.step(0, false, false), "fsync")
  assert_eq(empty.step(0, false, false), "close")
  let fd = new_transfer(false, false, 3, false, callback_writer=true)
  assert_eq(fd.step(0, false, false), "write")
  assert_eq(fd.step(0, false, false), "write")
  assert_eq(fd.position, 0)
  assert_eq(fd.amount, 3)
  assert_eq(fd.step(3, false, false), "done")
  let owned = new_transfer(false, true, 0, true, callback_writer=true)
  assert_eq(owned.step(0, false, false), "open")
  assert_eq(owned.step(0, false, false), "measure")
  assert_eq(owned.step(0, true, false), "close")
}

///|
test "a stream end position is inclusive" {
  assert_eq(read_size(3, 3, 512), 1)
  assert_eq(read_size(4, 3, 512), 0)
  assert_eq(read_size(4, 123, 32), 32)
}

///|
test "directories retain verbatim parents and mode categories" {
  assert_eq(parent_end("/a/b/"), 2)
  assert_eq(parent_end("./a//b"), 4)
  assert_eq(parent_end("relative"), 0)
  assert_eq(file_type(0x81a4), 1)
  assert_eq(file_type(0x41ed), 2)
  assert_eq(file_type(0xa1ff), 3)
  assert_eq(retryable("EBUSY"), true)
  assert_eq(retryable("ENOENT"), false)
}

///|
test "delegated watcher ref calls apply to the current children" {
  let refs : Array[(Int32, Int32)] = []
  let watch = WatchSet::new(true, (id, state) => refs.push((id, state)))
  watch.attach("", 1)
  watch.ref_children(false)
  watch.ref_children(false)
  watch.attach("child", 2)
  watch.ref_children(true)
  watch.detach("child")
  watch.ref_children(false)
  assert_eq(refs, [(1, 0), (1, 0), (1, 1), (2, 1), (2, -1), (1, 0)])
}

///|
test "recursive watchers propagate ref, prune subtrees and close once" {
  let refs : Array[(Int32, Int32)] = []
  let watch = WatchSet::new(false, (id, state) => refs.push((id, state)))
  watch.attach("", 1)
  watch.attach("a", 2)
  watch.attach("a/b", 3)
  watch.attach("ab", 4)
  watch.detach("a")
  watch.set_ref(true)
  watch.attach("ab", 5)
  assert_eq(watch.close(), true)
  assert_eq(watch.close(), false)
  watch.attach("late", 6)
  assert_eq(refs, [
    (1, 0),
    (2, 0),
    (3, 0),
    (4, 0),
    (2, -1),
    (3, -1),
    (1, 1),
    (4, 1),
    (5, -1),
    (1, -1),
    (4, -1),
    (6, -1),
  ])
}

///|
test "directory operations queue reads before close and reject sync overlap" {
  let directory = Directory::new()
  let order : Array[String] = []
  let read = fn() { order.push("read") }
  let close = fn() { order.push("close") }
  assert_eq(directory.reserve(false, false, read), "ready")
  assert_eq(directory.reserve(true, true, close), "busy")
  assert_eq(directory.reserve(false, false, read), "queued")
  assert_eq(directory.reserve(true, false, close), "queued")
  assert_eq(directory.reserve(false, false, read), "closed")
  directory.finish()
  assert_eq(order, ["read"])
  directory.finish()
  assert_eq(order, ["read", "close"])
  directory.finish()
  assert_eq(directory.reserve(true, true, close), "closed")
}

///|
test "directory drains deep queues of buffered results iteratively" {
  let directory = Directory::new()
  let mut completed = 0
  let read = fn() {
    completed += 1
    directory.finish()
  }
  assert_eq(directory.reserve(false, false, read), "ready")
  for _ in 0..<4096 {
    assert_eq(directory.reserve(false, false, read), "queued")
  }
  directory.finish()
  assert_eq(completed, 4096)
  assert_false(directory.busy)
  assert_false(directory.draining)
}

///|
test "copy decisions precede filesystem mutations" {
  assert_eq(copy_step(2, 0, false, true, true, true, false), "descendant")
  assert_eq(copy_step(1, 1, true, false, true, true, false), "same")
  assert_eq(copy_step(1, 3, false, false, true, true, false), "copy")
  assert_eq(copy_step(1, 3, false, false, true, false, false), "skip")
  assert_eq(copy_step(1, 1, false, false, true, false, true), "exists")
  assert_eq(copy_step(3, 1, false, false, true, true, true), "symlink")
  assert_eq(copy_step(2, 2, false, false, true, true, true), "merge")
  assert_eq(copy_step(2, 2, false, false, true, false, true), "exists")
  assert_eq(copy_step(3, 3, false, false, true, false, true), "symlink")
  assert_eq(link_step("/a", "/a/b", true, true), "linkInside")
  assert_eq(link_step("/a/b", "/a", true, true), "linkOutside")
  assert_eq(link_step("/a", "/a", true, true), "linkInside")
  assert_eq(link_step("/a", "/a", false, false), "replace")
  assert_eq(copy_step(2, 0, false, false, true, true, true), "mkdir")
  assert_eq(descendant("/tmp/a", "/tmp/ab"), false)
  assert_eq(descendant("/tmp/a", "/tmp/a/b"), true)
  assert_eq(descendant("/", "/tmp/a"), true)
}

///|
test "unfiltered copy separates a link entry from its physical target" {
  assert_eq(sync_copy_collision(1, 3, 2, false, false, false), "invalidParent")
  assert_eq(sync_copy_collision(1, 3, 1, true, false, false), "sameTarget")
  assert_eq(sync_copy_collision(1, 1, 1, true, false, false), "sameTarget")
  assert_eq(sync_copy_collision(2, 1, 1, false, false, false), "occupiedEntry")
  assert_eq(sync_copy_collision(2, 1, 1, false, true, false), "descend")
  assert_eq(sync_copy_collision(3, 3, 1, false, false, false), "continue")
  assert_eq(sync_copy_collision(3, 3, 0, false, false, false), "occupiedParent")
  assert_eq(sync_copy_collision(3, 3, 1, false, false, true), "occupiedParent")
}

///|
test "globstar keeps short and long paths live without following dot directories" {
  let matcher = (name, token) => name == token
  let prefixed = GlobCursor::new(["lib", "**", "index.js"])
  assert_false(prefixed.globstar)
  assert_true(prefixed.advance("lib", matcher).globstar)
  let start = GlobCursor::new(["**", "index.js"])
  assert_eq(start.advance("index.js", matcher).matched, true)
  let nested = start.advance("a", matcher)
  assert_eq(nested.matched, false)
  assert_eq(nested.subtree, true)
  assert_eq(nested.advance("index.js", matcher).matched, true)
  assert_eq(start.advance(".cache", matcher).subtree, false)
  let all = GlobCursor::new(["**"])
  assert_eq(all.directory, true)
  assert_eq(all.advance("leaf", matcher).matched, true)
}

///|
test "glob parent and literal-link continuations respect the active prefix" {
  let matcher = (name, token) => name == token
  let parent = GlobCursor::new(["a", "**", "..", "file"])
  assert_eq(parent.after_parent(), -1)
  assert_eq(parent.advance("a", matcher).after_parent(), 3)
  let direct = GlobCursor::new(["**", "link", "**"])
  assert_eq(direct.after_literal("link"), -1)
  let named = GlobCursor::new(["**", "dir", "link", "**"])
  assert_eq(named.after_literal("link"), -1)
  assert_eq(named.advance("dir", matcher).after_literal("link"), 3)
}

///|
test "Utf8Stream preserves a split Unicode character" {
  assert_eq(written_prefix("abc中def", 4), 3)
  assert_eq(written_prefix("abc中def", 6), 4)
  assert_eq(written_prefix("hello🌍world", 8), 5)
  assert_eq(written_prefix("hello🌍world", 9), 7)
}

///|
test "Utf8Stream close and flush order" {
  assert_eq(writer_step(1, 2, false, false, false, false, false), "idle")
  assert_eq(writer_step(2, 2, false, false, false, false, false), "idle")
  assert_eq(
    writer_step(2, 2, false, false, false, false, false, submitted=true),
    "write",
  )
  assert_eq(writer_step(3, 2, false, false, false, false, false), "write")
  assert_eq(writer_step(1, 2, false, false, false, true, false), "write")
  assert_eq(writer_step(1, 2, false, false, false, false, true), "write")
  assert_eq(writer_step(1, 2, false, true, false, false, true), "close")
  assert_eq(writer_step(1, 2, true, true, false, false, true), "wait")
  assert_eq(writer_step(1, 2, false, true, false, true, true), "flush")
  assert_true(writer_retry("EAGAIN", 2, 3))
  assert_false(writer_retry("EAGAIN", 3, 3))
  assert_true(writer_retry("EBUSY", 100, 0))
  assert_false(writer_retry("EIO", 0, 0))
  assert_false(writer_flush_error("EBADF"))
  assert_false(writer_flush_error("EOPNOTSUPP"))
  assert_true(writer_flush_error("EIO"))
}

///|
test "stream writev resumes across buffers and bounds retries without progress" {
  let task = StreamWrite::new([0, 2, 0, 3, 1])
  assert_eq(task.advance(3, ""), "write")
  assert_eq(task.index, 3)
  assert_eq(task.offset, 1)
  for _ in 0..<5 {
    assert_eq(task.advance(0, "EAGAIN"), "write")
  }
  assert_eq(task.advance(2, ""), "write")
  assert_eq(task.index, 4)
  assert_eq(task.offset, 0)
  assert_eq(task.advance(0, ""), "write")
  assert_eq(task.advance(1, ""), "done")
  let stuck = StreamWrite::new([1])
  for _ in 0..<5 {
    assert_eq(stuck.advance(0, ""), "write")
  }
  assert_eq(stuck.advance(0, ""), "noProgress")
  assert_eq(stuck.advance(0, "EIO"), "error")
}

///|
test "close waits for all pending requests and authorizes one release" {
  let handle = Handle::new(9)
  assert_eq(handle.web_status(), "")
  assert_eq(handle.web_lock(), "")
  assert_eq(handle.web_lock(), "locked")
  assert_eq(handle.web_status(), "locked")
  assert_eq(handle.begin(), 9)
  assert_eq(handle.begin(), 9)
  assert_true(handle.close())
  assert_eq(handle.web_status(), "closing")
  assert_eq(handle.number(), 9)
  assert_eq(handle.begin(), -1)
  assert_eq(handle.release(), -1)
  assert_false(handle.finish())
  assert_true(handle.finish())
  assert_eq(handle.release(), 9)
  assert_eq(handle.number(), -1)
  assert_eq(handle.web_status(), "closed")
  assert_false(handle.finish())
  assert_false(handle.close())
  assert_eq(handle.release(), -1)
}

///|
test "file handle transfer requires exclusive idle ownership" {
  let handle = Handle::new(0)
  assert_eq(handle.transfer_status(), "ready")
  handle.stream(true)
  assert_eq(handle.transfer_status(), "busy")
  handle.stream(false)
  assert_eq(handle.begin(), 0)
  assert_eq(handle.transfer_status(), "busy")
  assert_false(handle.finish())
  assert_eq(handle.transfer_status(), "ready")
  handle.phase = Transferred
  assert_eq(handle.number(), -1)
  assert_eq(handle.begin(), -1)
  assert_eq(handle.release(), -1)
  assert_eq(handle.transfer_status(), "transferred")
}

///|
test "closing retains an attached stream until its queued operations finish" {
  let handle = Handle::new(14)
  handle.stream(true)
  assert_true(handle.close())
  assert_eq(handle.begin(), -1)
  assert_eq(handle.release(), -1)
  assert_eq(handle.retain(), 14)
  assert_false(handle.finish())
  assert_eq(handle.retain(), 14)
  handle.stream(false)
  assert_eq(handle.release(), -1)
  assert_eq(handle.retain(), 14)
  assert_false(handle.finish())
  assert_true(handle.finish())
  assert_eq(handle.retain(), -1)
  assert_eq(handle.release(), 14)
  assert_eq(handle.retain(), -1)
}

///|
test "watch snapshots distinguish replacement, new children, and vanished roots" {
  let stopped : Array[Int32] = []
  let tree = WatchSet::new(true, (id, state) => {
    if state < 0 {
      stopped.push(id)
    }
  })
  assert_eq(tree.observe("", 2, true), "init")
  tree.attach("", 1)
  assert_eq(tree.observe("a", 2, false), "rename")
  tree.attach("a", 2)
  assert_eq(tree.observe("a", 2, false), "scan")
  assert_eq(tree.observe("a/file", 1, false), "rename")
  assert_eq(tree.observe("a/file", 1, false), "change")
  assert_eq(tree.observe("ab", 3, true), "init")
  tree.attach("ab", 3)
  assert_eq(tree.observe("ab", 3, false), "rename")
  assert_eq(tree.observe("a", 1, false), "rename")
  assert_eq(tree.observe("a/file", 0, false), "skip")
  assert_eq(stopped, [2])
  assert_eq(tree.observe("", 0, false), "rename")
  assert_eq(stopped, [2, 1, 3])
  assert_true(tree.entries.is_empty())
  assert_true(tree.handles.is_empty())
  assert_true(tree.close())
  assert_eq(tree.observe("late", 1, false), "skip")
}

///|
test "cancelled native requests release after completion without notifying twice" {
  let requests = Requests::new()
  let first = requests.start("stat", "FSReqCallback")
  let second = requests.start("fstat", "FSReqPromise")
  assert_true(requests.cancel(first))
  assert_false(requests.cancel(first))
  requests.drain()
  assert_true(requests.finish(second))
  assert_false(requests.cancel(second))
  let visible = []
  requests.visit((owner, name) => visible.push((owner, name)))
  assert_eq(visible, [("stat", "FSReqCallback"), ("fstat", "FSReqPromise")])
  requests.drain()
  assert_eq(requests.pending.length(), 1)
  assert_false(requests.finish(first))
  assert_false(requests.finish(first))
  requests.drain()
  assert_true(requests.pending.is_empty())
}

///|
test "watch overflow preserves queued entries only in ignore mode" {
  let q = Backlog::new(1, false)
  assert_eq(q.enqueue(1), "queued")
  assert_eq(q.enqueue(2), "drop")
  assert_eq(q.take(-1), 1)
  assert_eq(q.take(-1), -1)
  let q = Backlog::new(1, true)
  assert_eq(q.enqueue(1), "queued")
  assert_eq(q.enqueue(2), "error")
  assert_eq(q.take(-1), -1)
  let empty = Backlog::new(0, true)
  assert_eq(empty.enqueue(3), "error")
  assert_eq(empty.take(-1), -1)
}

///|
test "regular file backing and unknown-length storage" {
  assert_eq(read_storage(0, false, true, 32768), "chunks")
  assert_eq(read_storage(12, true, true, 32768), "pooled")
  assert_eq(read_storage(12, true, false, 32768), "direct")
  assert_eq(read_storage(12, false, false, 32768), "dedicated")
  assert_eq(read_storage(32768, true, true, 32768), "direct")
  assert_eq(read_storage(524289, true, false, 32768), "dedicated")
  assert_eq(read_storage(2147483648.0, true, false, 32768), "chunks")
}

///|
test "a bounded unknown-size read takes one probe byte and closes on error" {
  let task = new_transfer(true, true, 0, false)
  assert_eq(task.step(0, false, false), "open")
  assert_eq(task.step(0, false, false), "fstat")
  task.bound_read(5, true)
  assert_eq(task.step(0, false, false), "read")
  assert_eq(task.amount, 5)
  assert_eq(task.step(3, false, false), "read")
  assert_eq(task.amount, 2)
  assert_eq(task.step(2, false, false), "probe")
  assert_eq(task.amount, 1)
  assert_eq(task.step(1, false, false), "overflow")
  assert_eq(task.step(0, true, false), "close")
  assert_eq(task.step(0, false, false), "done")
  assert_eq(task.position, 5)
}

///|
test "zero-capacity probes and borrowed callback reads" {
  for callback in [false, true] {
    let task = new_transfer(true, false, 0, false)
    assert_eq(task.step(0, false, false), "fstat")
    task.bound_read(0, callback)
    assert_eq(task.step(0, false, false), "probe")
    assert_eq(
      task.step(1, false, false),
      if callback {
        "done"
      } else {
        "overflow"
      },
    )
  }
  let task = new_transfer(true, false, 0, false)
  assert_eq(task.step(0, false, false), "fstat")
  task.bound_read(0, false)
  assert_eq(task.step(0, false, false), "probe")
  assert_eq(task.step(0, false, false), "done")
}

///|
test "watchFile counts references across subscriptions and ignores stopped handles" {
  let controls : Array[(Int32, Int32)] = []
  let set = WatchSet::new(true, (id, action) => controls.push((id, action)))
  set.attach("", 7)
  let listeners = PollRefs::new(set)
  listeners.subscribe(true)
  listeners.hold(false)
  assert_true(set.referenced)
  listeners.hold(false)
  listeners.hold(false)
  assert_false(set.referenced)
  listeners.hold(true)
  listeners.hold(true)
  listeners.hold(true)
  listeners.subscribe(false)
  assert_true(set.referenced)
  listeners.hold(false)
  assert_false(set.referenced)
  assert_true(set.close())
  listeners.hold(true)
  listeners.subscribe(true)
  assert_eq(controls, [(7, 0), (7, 1), (7, 0), (7, -1)])
}

///|
test "removing all watchFile listeners releases every outstanding ref" {
  let controls : Array[(Int32, Int32)] = []
  let set = WatchSet::new(true, (id, action) => controls.push((id, action)))
  set.attach("", 9)
  let listeners = PollRefs::new(set)
  listeners.subscribe(true)
  listeners.clear()
  listeners.hold(true)
  assert_false(set.referenced)
  assert_true(set.close())
  assert_eq(controls, [(9, 0), (9, -1)])
}
