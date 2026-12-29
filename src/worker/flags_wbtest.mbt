///|
test "worker internal modules follow the last exposure flag" {
  let applied = []
  let errors = []
  for inherited in [false, true] {
    let _ = worker_flags(
      ["--expose_internals", "--no-expose-internals"],
      inherited,
      flag => applied.push(flag),
      error => errors.push(error),
      _ => (),
    )
    let _ = worker_flags(
      ["--no-expose-internals", "--expose-internals"],
      inherited,
      flag => applied.push(flag),
      error => errors.push(error),
      _ => (),
    )
  }
  assert_eq(applied, ["--expose-internals", "--expose-internals"])
  assert_eq(errors, [])
}

///|
test "propagate preloads and heap settings without starting the parent entry" {
  let args = []
  let bad = []
  let limits = []
  let _ = worker_flags(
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
  let _ = worker_flags(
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
  let _ = worker_flags(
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

///|
test "worker Navigator options preserve order for inherited and explicit flags" {
  for inherited in [false, true] {
    let applied = []
    let errors = []
    let _ = worker_flags(
      [
        "--no_experimental_global_navigator", "--experimental-global-navigator",
        "--no-experimental-global-navigator=false",
      ],
      inherited,
      flag => applied.push(flag),
      error => errors.push(error),
      _ => (),
    )
    assert_eq(applied, [
      "--no-experimental-global-navigator", "--experimental-global-navigator",
      "--no-experimental-global-navigator",
    ])
    assert_eq(errors, [])
  }
}

///|
test "dedicated worker flag accepts both polarities in order" {
  for inherited in [false, true] {
    let applied = []
    let invalid = []
    let visible = worker_flags(
      [
        "--experimental_web_worker", "--no-experimental-web-worker",
        "--experimental-web-worker",
      ],
      inherited,
      flag => applied.push(flag),
      error => invalid.push(error),
      _ => (),
    )
    assert_eq(visible, 3)
    assert_eq(invalid, [])
    assert_eq(applied, [
      "--experimental-web-worker", "--no-experimental-web-worker",
      "--experimental-web-worker",
    ])
  }
}

///|
test "worker module detection and explicit input type are independent" {
  for inherited in [false, true] {
    let applied = []
    let invalid = []
    let visible = worker_flags(
      [
        "--no_experimental_detect_module", "--input-type", "module",
        "--experimental-detect-module=false", "--no-experimental-detect-module",
      ],
      inherited,
      flag => applied.push(flag),
      error => invalid.push(error),
      _ => (),
    )
    assert_eq(visible, 5)
    assert_eq(invalid, [])
    assert_eq(applied, [
      "--no-experimental-detect-module", "--experimental-detect-module",
      "--no-experimental-detect-module", "--input-type=module",
    ])
  }
}

///|
test "worker boolean switches ignore inline text and preserve polarity" {
  let args = []
  let bad = []
  let _ = worker_flags(
    [
      "--experimental-eventsource", "--no-experimental-eventsource", "--experimental-websocket",
      "--no-experimental-websocket", "--experimental-websocket=no",
      "--experimental-sqlite", "--no-experimental-sqlite",
    ],
    false,
    value => args.push(value),
    value => bad.push(value),
    _ => (),
  )
  assert_eq(args, [
    "--experimental-eventsource", "--no-experimental-eventsource", "--experimental-websocket",
    "--no-experimental-websocket", "--experimental-websocket",
    "--experimental-sqlite", "--no-experimental-sqlite",
  ])
  assert_eq(bad, [])
}

///|
test "worker type stripping, source maps and warning filter options" {
  let args = []
  let bad = []
  let _ = worker_flags(
    [
      "--strip-types", "--no-strip-types", "--experimental-strip-types", "--no-experimental-strip-types",
      "--enable-source-maps", "--no-enable-source-maps", "--disable-warning=DEP0005",
      "--disable-warning", "ExperimentalWarning", "--disable-warning",
    ],
    false,
    value => args.push(value),
    value => bad.push(value),
    _ => (),
  )
  assert_eq(args, [
    "--strip-types", "--no-strip-types", "--experimental-strip-types", "--no-experimental-strip-types",
    "--enable-source-maps", "--no-enable-source-maps", "--disable-warning=DEP0005",
    "--disable-warning", "ExperimentalWarning",
  ])
  assert_eq(bad, ["--disable-warning requires an argument"])
}

///|
test "worker entry flags stay visible without being reexecuted" {
  let args = []
  let bad = []
  let visible = worker_flags(
    [
      "--input-type=wrong", "-e", "provided by parent", "--trace_warnings", "--input-type",
      "commonjs", "--", "--ignore",
    ],
    false,
    value => args.push(value),
    value => bad.push(value),
    _ => (),
  )
  assert_eq(visible, 6)
  assert_eq(args, ["--trace-warnings", "--input-type=commonjs"])
  assert_eq(bad, [])
}

///|
test "worker network flags preserve explicit options and inherited defaults" {
  let flags = [
    "--dns-result-order=ipv4first", "--network-family-autoselection-attempt-timeout",
    "200", "--no-network-family-autoselection", "--network-family-autoselection",
    "--enable-network-family-autoselection", "--dns-result-order", "verbatim", "--network-family-autoselection-attempt-timeout=120",
  ]
  for inherited in [false, true] {
    let args = []
    let bad = []
    let _ = worker_flags(
      FixedArray::from_array(flags),
      inherited,
      value => args.push(value),
      value => bad.push(value),
      _ => (),
    )
    assert_eq(args, flags)
    assert_eq(bad, [])
  }
}

///|
test "worker invalid input types are rejected before any thread is created" {
  let bad = []
  for
    flags in [
      ["--input-type=bad"],
      ["--input-type="],
      ["--disable-warning", "--no-warnings"],
    ] {
    let _ = worker_flags(
      FixedArray::from_array(flags),
      false,
      _ => (),
      value => bad.push(value),
      _ => (),
    )
  }
  assert_eq(bad, [
    "--input-type must be \"module\",\"commonjs\", \"module-typescript\" or \"commonjs-typescript\"",
    "--input-type= requires an argument", "--disable-warning requires an argument",
  ])
}

///|
test "worker synchronous I/O tracing follows the last flag" {
  let applied = []
  let errors = []
  let _ = worker_flags(
    ["--trace_sync_io", "--no-trace-sync-io", "--trace-sync-io"],
    false,
    flag => applied.push(flag),
    error => errors.push(error),
    _ => (),
  )
  assert_eq(applied, ["--trace-sync-io", "--no-trace-sync-io", "--trace-sync-io"])
  assert_eq(errors, [])
}

///|
test "worker async context flags accept inherited and explicit settings" {
  for inherited in [false, true] {
    let applied = []
    let errors = []
    let _ = worker_flags(
      ["--no-async-context-frame", "--async_context_frame"],
      inherited,
      flag => applied.push(flag),
      error => errors.push(error),
      _ => (),
    )
    assert_eq(applied, ["--no-async-context-frame", "--async-context-frame"])
    assert_eq(errors, [])
  }
}

///|
test "worker startup separates process-wide and per-thread options" {
  let applied = []
  let errors = []
  let visible = worker_flags(
    [
      "--title", "parent", "--trace_exit", "--stack_trace_limit", "+3",
      "--no-trace-exit", "--stack-trace-limit=-1",
    ],
    true,
    flag => applied.push(flag),
    error => errors.push(error),
    _ => (),
  )
  assert_eq(visible, 7)
  assert_eq(applied, [
    "--trace-exit", "--stack-trace-limit=+3", "--no-trace-exit",
    "--stack-trace-limit=-1",
  ])
  assert_eq(errors, [])
  let _ = worker_flags(
    ["--title=local", "--stack-trace-limit=3", "--trace-exit"],
    false,
    flag => applied.push(flag),
    error => errors.push(error),
    _ => (),
  )
  assert_eq(errors, ["--title=local", "--stack-trace-limit=3"])
  assert_eq(applied.length(), 5)
}

///|
test "worker symlink controls are independent and preserve CLI order" {
  for inherited in [false, true] {
    let applied = []
    let errors = []
    let visible = worker_flags(
      [
        "--preserve_symlinks_main", "--preserve-symlinks",
        "--no-preserve-symlinks-main", "--no-preserve_symlinks",
      ],
      inherited,
      flag => applied.push(flag),
      error => errors.push(error),
      _ => (),
    )
    assert_eq(visible, 4)
    assert_eq(applied, [
      "--preserve-symlinks-main", "--preserve-symlinks",
      "--no-preserve-symlinks-main", "--no-preserve-symlinks",
    ])
    assert_eq(errors, [])
  }
}

///|
test "worker mounts retain a spaced source and reject a missing value" {
  for inherited in [false, true] {
    let applied = []
    let errors = []
    let visible = worker_flags(
      ["--experimental-vfs", "--vfs_load", "a b", "--vfs-load"],
      inherited,
      flag => applied.push(flag),
      error => errors.push(error),
      _ => (),
    )
    assert_eq(visible, 4)
    assert_eq(applied, ["--experimental-vfs", "--vfs-load", "a b"])
    assert_eq(errors, ["--vfs-load requires an argument"])
  }
}

///|
test "worker module trace validates the final mode before starting" {
  for inherited in [false, true] {
    let applied = []
    let errors = []
    let visible = worker_flags(
      [
        "--trace-require-module=bad", "--experimental-print-required-tla",
        "--trace_require_module", "no-node-modules",
      ],
      inherited,
      flag => applied.push(flag),
      error => errors.push(error),
      _ => (),
    )
    assert_eq(visible, 4)
    assert_eq(applied, [
      "--experimental-print-required-tla", "--trace-require-module=no-node-modules",
    ])
    assert_eq(errors, [])
    let count = worker_flags(
      ["--trace-require-module=all", "--trace-require-module=bad"],
      inherited,
      flag => applied.push(flag),
      error => errors.push(error),
      _ => (),
    )
    assert_eq(count, 2)
    assert_eq(errors, ["invalid value for --trace-require-module"])
  }
}

///|
test "worker text import can be enabled and disabled in order" {
  for inherited in [false, true] {
    let applied = []
    let errors = []
    let visible = worker_flags(
      ["--experimental_import_text", "--no-experimental-import-text"],
      inherited,
      flag => applied.push(flag),
      error => errors.push(error),
      _ => (),
    )
    assert_eq(visible, 2)
    assert_eq(applied, [
      "--experimental-import-text", "--no-experimental-import-text",
    ])
    assert_eq(errors, [])
  }
}

///|
test "worker VM modules accept the inherited and explicit flags in order" {
  for inherited in [false, true] {
    let applied = []
    let invalid = []
    let visible = worker_flags(
      ["--experimental_vm_modules", "--no-experimental-vm-modules"],
      inherited,
      flag => applied.push(flag),
      error => invalid.push(error),
      _ => (),
    )
    assert_eq(visible, 2)
    assert_eq(invalid, [])
    assert_eq(applied, [
      "--experimental-vm-modules", "--no-experimental-vm-modules",
    ])
  }
}
