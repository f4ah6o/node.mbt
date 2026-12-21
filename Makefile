# The guest application is always read from disk by the executable.
# Only the runtime itself is compiled into .rodata.
SHELL := /bin/sh
export RUST_LOG := warn
MOON_HOME ?= $(abspath $(dir $(shell command -v moon))/..)
WASM := .deps/wasmtime-v51.0.2-x86_64-linux-c-api
WASM_LIB := $(WASM)/lib/libwasmtime.a
QJS := .deps/quickjs/src/native
NM_DUMP_LEAKS ?= 0
CPPFLAGS += -isystem $(QJS) -isystem .deps/libuv-v1.48.0/include -isystem $(MOON_HOME)/include -D_GNU_SOURCE
ifeq ($(NM_DUMP_LEAKS),1)
CPPFLAGS += -DNM_DUMP_LEAKS
endif
# Update build/flags.stamp at parse time whenever NM_DUMP_LEAKS changes so
# Make never reuses stale objects compiled with different CPPFLAGS.
_NM_FLAGS_STAMP := $(shell mkdir -p build && printf 'NM_DUMP_LEAKS=%s\n' '$(NM_DUMP_LEAKS)' > build/flags.stamp.tmp && (cmp -s build/flags.stamp.tmp build/flags.stamp 2>/dev/null && rm -f build/flags.stamp.tmp || mv build/flags.stamp.tmp build/flags.stamp))
CFLAGS ?= -O2 -g -fno-strict-aliasing -fwrapv
QJS_OBJ := $(addprefix build/qjs-,quickjs.o cutils.o dtoa.o libregexp.o libunicode.o)
HOST_OBJ := build/host.o build/addon.o build/performance.o build/sqlite/sqlite3.o build/sqlite.o build/wasm.o build/signals.o build/intl.o build/vm.o build/crypto.o build/utilities.o build/dns.o build/child.o build/async_hooks.o build/http2.o build/dgram.o build/zlib.o build/modules.o build/platform.o build/fs.o build/js_stream.o build/net.o build/buffer.o build/worker.o build/tls.o build/x509.o build/embedded.o
JS_LIB := lib/buffer.js lib/events.js lib/path.js lib/process.js lib/trace_events.js lib/async_hooks.js lib/domain.js lib/utilities.js lib/console.js lib/stream.js lib/crypto.js lib/readline.js lib/zlib.js lib/zlib_iter.js lib/fs.js lib/zip.js lib/stream_iter.js lib/platform.js lib/intl.js lib/sqlite.js lib/diagnostics.js lib/vm.js lib/repl.js lib/serialization.js lib/child_process.js lib/ipc.js lib/signals.js lib/net.js lib/js_stream.js lib/cluster.js lib/dgram.js lib/dns.js lib/tls.js lib/http.js lib/http2.js lib/https.js lib/web.js lib/webstorage.js lib/histogram.js lib/wasm.js lib/worker.js lib/addon.js lib/websocket.js lib/eventsource.js lib/test.js lib/test_cli.js lib/performance.js lib/typescript.js lib/options.js lib/hooks.js lib/loader.js
JS_SRC := $(shell find src/runtime src/addon src/sqlite src/wasm src/console src/repl src/serialization src/diagnostics src/readline src/stream src/path src/buffer src/fs src/utilities src/net src/http src/web src/tls src/worker src/http2 src/async_hooks src/zlib -name '*.mbt' -o -name moon.pkg)

.PHONY: all diag test deps
all: dist/node-mbt
diag:
	$(MAKE) dist/node-mbt-diag NM_DUMP_LEAKS=1
deps: $(WASM_LIB) .deps/ready .deps/node-v26.15.0.tar.xz

.deps/ready: scripts/dependencies.py
	python3 $<
	touch $@

build dist:
	mkdir -p $@

build/quickjs.c: .deps/ready scripts/quickjs.py scripts/quickjs_async.py scripts/quickjs_utilities.py scripts/quickjs_dispose.py scripts/quickjs_worker.py scripts/quickjs_wasm.py | build
	python3 scripts/quickjs.py $(QJS)/quickjs.c $@

build/qjs-quickjs.o: build/quickjs.c build/flags.stamp
	$(CC) $(CPPFLAGS) $(CFLAGS) -c $< -o $@

build/qjs-%.o: .deps/ready | build
	$(CC) $(CPPFLAGS) $(CFLAGS) -c $(QJS)/$*.c -o $@

build/intl.o: native/intl.cc native/host.h .deps/ready | build
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) -std=c++17 -Wall -Wextra -O2 -g -c $< -o $@

# Only the eight standalone compression translation units are compiled.
# Keep our z_* symbols distinct from system zlib used by other libraries.
.deps/node-v26.15.0.tar.xz: scripts/dependencies.py
	python3 scripts/dependencies.py --upstream

build/compat-zlib/libcompat-z.a: scripts/build_zlib.py .deps/node-v26.15.0.tar.xz | build
	python3 $< --archive .deps/node-v26.15.0.tar.xz --out build/compat-zlib --cc "$(CC)" --ar "$(AR)"

HAVE_BROTLI_SHARED_DICTIONARY := $(shell printf '#include <stddef.h>\n#include <brotli/encode.h>\n#include <brotli/decode.h>\nvoid probe(BrotliEncoderState *e, BrotliDecoderState *d) { BrotliEncoderPreparedDictionary *p = BrotliEncoderPrepareDictionary(BROTLI_SHARED_DICTIONARY_RAW, 0, NULL, BROTLI_MAX_QUALITY, NULL, NULL, NULL); (void)BrotliEncoderAttachPreparedDictionary(e, p); BrotliEncoderDestroyPreparedDictionary(p); (void)BrotliDecoderAttachDictionary(d, BROTLI_SHARED_DICTIONARY_RAW, 0, NULL); }\n' | $(CC) $(CPPFLAGS) -x c -fsyntax-only - 2>/dev/null && echo 1 || echo 0)
build/zlib.o: CPPFLAGS += -Ibuild/compat-zlib/include -DZ_PREFIX -DHAVE_BROTLI_SHARED_DICTIONARY=$(HAVE_BROTLI_SHARED_DICTIONARY)
build/zlib.o: build/compat-zlib/libcompat-z.a

# The archive provides SQLite's standalone amalgamation. Compile only sqlite3.c.
build/sqlite/sqlite3.o: scripts/build_sqlite.py .deps/node-v26.15.0.tar.xz | build
	python3 $< --archive .deps/node-v26.15.0.tar.xz --out build/sqlite --cc "$(CC)"

build/sqlite.o: CPPFLAGS += -Ibuild/sqlite -DSQLITE_ENABLE_SESSION -DSQLITE_ENABLE_PREUPDATE_HOOK
build/sqlite.o: build/sqlite/sqlite3.o

$(WASM_LIB): scripts/dependencies.py
	python3 $< --wasmtime
	touch $@

build/wasm.o: CPPFLAGS += -isystem $(WASM)/include
build/wasm.o: $(WASM_LIB)

# Only the public Node-API declarations are used to build the local ABI.
build/addon/exports.list: scripts/build_addon.py .deps/node-v26.15.0.tar.xz | build
	python3 $< --archive .deps/node-v26.15.0.tar.xz --out build/addon

build/addon.o: CPPFLAGS += -Ibuild/addon
build/addon.o: build/addon/exports.list $(wildcard native/addon*.h)

build/host.o: build/flags.stamp
build/net.o build/dgram.o build/child.o: native/net.h
build/tls.o build/x509.o: native/x509.h

build/%.o: native/%.c native/host.h .deps/ready | build
	$(CC) $(CPPFLAGS) $(CFLAGS) -Wall -Wextra -Wno-unused-parameter -Werror=implicit-function-declaration -c $< -o $@

# Imported worktrees and archived sources can have older mtimes than an
# incremental output. Ask moon to check its graph before embedding the JS.
.PHONY: check-runtime
check-runtime:
build/runtime.js: check-runtime moon.mod $(JS_SRC) scripts/moon_build_artifact.py | build
	python3 scripts/moon_build_artifact.py --root "$(CURDIR)" --target js --package src/runtime --expect-package f4ah6o/node/runtime --expect-package runtime --out $@

build/bootstrap.js: scripts/bootstrap.py lib/engine.js build/runtime.js $(JS_LIB) | build
	python3 scripts/bootstrap.py $(JS_LIB)

build/amaro/manifest.json: scripts/build_amaro.py scripts/build_sqlite.py .deps/node-v26.15.0.tar.xz | build
	python3 $< --archive .deps/node-v26.15.0.tar.xz --out build/amaro

build/embedded.o: native/embedded.S build/bootstrap.js build/amaro/manifest.json
	$(CC) -c $< -o $@

build/host.a: $(HOST_OBJ) $(QJS_OBJ)
	$(AR) rcs $@.new $^
	mv $@.new $@

# The MoonBit cache does not track archives named in cc-link-flags.
# Re-link after a direct "moon build" as well as after changes to C or JS.
# Resolve via moon_build_artifact.py with checkout-local --target-dir so both
# standalone checkouts and moon.work workspaces never pick up stale artifacts.
dist/node-mbt: build/host.a $(WASM_LIB) build/compat-zlib/libcompat-z.a src/native/moon.pkg $(wildcard src/native/*.mbt) moon.mod scripts/moon_build_artifact.py | dist
ifeq ($(NM_DUMP_LEAKS),1)
	$(error dist/node-mbt is reserved for normal builds; use 'make diag' or 'make dist/node-mbt-diag NM_DUMP_LEAKS=1')
endif
	python3 scripts/moon_build_artifact.py --root "$(CURDIR)" --target native --package src/native --expect-package f4ah6o/node/native --expect-package native --out $@

dist/node-mbt-diag: build/host.a $(WASM_LIB) build/compat-zlib/libcompat-z.a src/native/moon.pkg $(wildcard src/native/*.mbt) moon.mod scripts/moon_build_artifact.py | dist
ifneq ($(NM_DUMP_LEAKS),1)
	$(error dist/node-mbt-diag requires NM_DUMP_LEAKS=1; use 'make diag')
endif
	rm -f $@
	python3 scripts/moon_build_artifact.py --root "$(CURDIR)" --target native --package src/native --expect-package f4ah6o/node/native --expect-package native --out $@

test: all
	bash tests/scripts_smoke.sh

.PHONY: browser
browser: build/node-mbt.browser.js

build/node-mbt.browser.js: build/runtime.js scripts/browser.py lib/browser.js lib/browser_fs.js lib/buffer.js lib/events.js lib/path.js lib/options.js lib/hooks.js lib/loader.js
	python3 scripts/browser.py

.PHONY: test-core test-js test-apps upstream-deps test-upstream
test-js:
	moon test --target js

test-core: all
	bash tests/scripts_smoke.sh --core

test-apps: all
	bash tests/scripts_smoke.sh --apps

upstream-deps:
	python3 scripts/dependencies.py --upstream

test-upstream: all upstream-deps
	bash tests/scripts_smoke.sh --upstream

.PHONY: verify
verify:
	python3 scripts/verify.py
