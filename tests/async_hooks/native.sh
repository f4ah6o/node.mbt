#!/bin/sh
# Run from the repository root after make.
set -eu
work=$(mktemp -d "${TMPDIR:-/tmp}/node-mbt-frame.XXXXXXXX")
trap 'rm -f "$work/check"; rmdir "$work"' EXIT
"${CC:-cc}" -std=gnu11 -Wall -Wextra -Wno-unused-parameter \
  -Inative -I.deps/quickjs/src/native -I.deps/libuv-v1.48.0/include \
  tests/async_hooks/native.c native/async_hooks.c build/qjs-*.o -lm -lpthread -o "$work/check"
"$work/check"
