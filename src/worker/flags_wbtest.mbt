///|
test "propagate preloads and heap settings without starting the parent entry" {
  let args = []
  let bad = []
  let limits = []
  worker_flags(
    [
      "-r", "./preload.cjs", "--import=./setup.mjs", "-C", "development", "--max-old-space-size=64",
      "--no-warnings", "-e", "--import=not-a-flag",
    ],
    true,
    value => args.push(value),
    value => bad.push(value),
    value => limits.push(value),
  )
  assert_eq(args, [
    "-r", "./preload.cjs", "--import=./setup.mjs", "-C", "development", "--no-warnings",
  ])
  assert_eq(limits, ["64"])
  assert_eq(bad, [])
}

///|
test "explicit worker options reject process settings and missing values" {
  let args = []
  let bad = []
  worker_flags(
    ["--no-addons", "--max_old_space_size=32", "--title=x", "--require"],
    false,
    value => args.push(value),
    value => bad.push(value),
    _ => (),
  )
  assert_eq(args, ["--no-addons"])
  assert_eq(bad, [
    "--max_old_space_size=32", "--title=x", "--require requires an argument",
  ])
}

///|
test "worker web storage flags preserve the file and enable switch" {
  let args = []
  let bad = []
  worker_flags(
    [
      "--webstorage", "--localstorage-file=store.db", "--no-webstorage", "--localstorage-file",
    ],
    false,
    value => args.push(value),
    value => bad.push(value),
    _ => (),
  )
  assert_eq(args, [
    "--webstorage", "--localstorage-file=store.db", "--no-webstorage",
  ])
  assert_eq(bad, ["--localstorage-file requires an argument"])
}
