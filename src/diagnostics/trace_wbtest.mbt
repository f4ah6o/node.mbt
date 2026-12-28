///|
test "trace categories keep independent owners and exact group matching" {
  let state = TraceCategories::new()
  state.change("node.fs", true)
  state.change("node.console", true)
  state.change("", true)
  state.change("node.fs", true)
  state.change("node.fs", false)
  assert_eq(state.list(), "node.console,node.fs")
  assert_true(state.active("node,node.fs,node.fs.sync"))
  assert_false(state.active("node,node.fs.watch"))
  state.change("node.fs", false)
  assert_false(state.active("node,node.fs,node.fs.sync"))
  state.change("node", true)
  assert_true(state.active("node,node.fs,node.fs.sync"))
  state.change("node", false)
  state.change("node.console", false)
  assert_eq(state.list(), "")
}

///|
test "trace filenames only interpolate the supported placeholders" {
  assert_eq(
    trace_filename("${pid}-${rotation}.${pid}.${unknown}", "42", "3"),
    "42-3.42.${unknown}",
  )
}

///|
test "asynchronous trace lifetime closes once and preserves callback identity" {
  let state = TraceLifetimes::new()
  state.types[13] = "Timeout"
  state.types[19] = "Immediate"
  assert_eq(state.lookup(13, false), "Timeout_CALLBACK")
  assert_eq(state.lookup(19, true), "Immediate")
  assert_eq(state.lookup(19, true), "")
  assert_eq(state.lookup(13, true), "Timeout")
  assert_eq(state.lookup(13, false), "")
}

///|
test "directory cursor operations differ from listing a path" {
  assert_eq(trace_sync_name("scandir"), "fs.sync.readdir")
  assert_eq(trace_sync_name("opendir"), "fs_dir.sync.opendir")
  assert_eq(trace_sync_name("readdir"), "fs_dir.sync.readdir")
  assert_eq(trace_sync_name("write"), "fs.sync.write")
}

///|
test "whole-file jobs report the operation, not the host request name" {
  assert_eq(trace_async_name("readFileJob"), "read")
  assert_eq(trace_async_name("writeFileJob"), "write")
  assert_eq(trace_async_name("read"), "read")
  assert_eq(trace_async_name("scandir"), "scandir")
}
