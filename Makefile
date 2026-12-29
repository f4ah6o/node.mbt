# The guest application is always read from disk by the executable.
# Only the runtime itself is compiled into .rodata.
SHELL := /bin/sh
export RUST_LOG := warn
MOON_HOME ?= $(abspath $(dir $(shell command -v moon))/..)
WASM := .deps/wasmtime-v51.0.2-x86_64-linux-c-api
WASM_LIB := $(WASM)/lib/libwasmtime.a
QJS := .deps/quickjs/src/native

# Build profile: full (default), standard, dsh, minimal
PROFILE ?= full
NM_DUMP_LEAKS ?= 0
DEBUG ?= 0
SEPARATE_DEBUG ?= 0
ifeq ($(DEBUG),1)
STRIP ?= 0
else ifeq ($(NM_DUMP_LEAKS),1)
STRIP ?= 0
else
STRIP ?= 1
endif

NM_BOOTSTRAP_BYTECODE ?= 1
NM_COMPRESS_ASSETS ?= 1
NM_GC_SECTIONS ?= 1

# Profile feature defaults (overridable on command line)
ifeq ($(PROFILE),full)
NM_FEAT_WASM ?= 1
NM_FEAT_AMARO ?= 1
NM_FEAT_SQLITE ?= 1
NM_FEAT_HTTP2 ?= 1
NM_FEAT_ZLIB ?= 1
NM_FEAT_TLS ?= 1
NM_FEAT_INTL ?= 1
NM_FEAT_ADDON ?= 1
else ifeq ($(PROFILE),standard)
NM_FEAT_WASM ?= 0
NM_FEAT_AMARO ?= 0
NM_FEAT_SQLITE ?= 1
NM_FEAT_HTTP2 ?= 1
NM_FEAT_ZLIB ?= 1
NM_FEAT_TLS ?= 1
NM_FEAT_INTL ?= 1
NM_FEAT_ADDON ?= 1
else ifeq ($(PROFILE),dsh)
NM_FEAT_WASM ?= 0
NM_FEAT_AMARO ?= 0
NM_FEAT_SQLITE ?= 0
NM_FEAT_HTTP2 ?= 0
NM_FEAT_ZLIB ?= 1
NM_FEAT_TLS ?= 1
NM_FEAT_INTL ?= 1
NM_FEAT_ADDON ?= 1
else ifeq ($(PROFILE),minimal)
NM_FEAT_WASM ?= 0
NM_FEAT_AMARO ?= 0
NM_FEAT_SQLITE ?= 0
NM_FEAT_HTTP2 ?= 0
NM_FEAT_ZLIB ?= 0
NM_FEAT_TLS ?= 0
NM_FEAT_INTL ?= 0
NM_FEAT_ADDON ?= 0
else
$(error Unknown PROFILE '$(PROFILE)'; expected full, standard, dsh, or minimal)
endif

ifeq ($(NM_FEAT_AMARO),1)
ifneq ($(NM_FEAT_WASM),1)
$(error Invalid feature combination: NM_FEAT_AMARO=1 requires NM_FEAT_WASM=1)
endif
endif

# Feature preprocessor definitions
FEAT_CPPFLAGS := \
	-DNM_FEAT_WASM=$(NM_FEAT_WASM) \
	-DNM_FEAT_AMARO=$(NM_FEAT_AMARO) \
	-DNM_FEAT_SQLITE=$(NM_FEAT_SQLITE) \
	-DNM_FEAT_HTTP2=$(NM_FEAT_HTTP2) \
	-DNM_FEAT_ZLIB=$(NM_FEAT_ZLIB) \
	-DNM_FEAT_TLS=$(NM_FEAT_TLS) \
	-DNM_FEAT_INTL=$(NM_FEAT_INTL) \
	-DNM_FEAT_ADDON=$(NM_FEAT_ADDON) \
	-DNM_BOOTSTRAP_BYTECODE=$(NM_BOOTSTRAP_BYTECODE) \
	-DNM_COMPRESS_ASSETS=$(NM_COMPRESS_ASSETS)

CPPFLAGS += -isystem $(QJS) -isystem build/compat-uv/include -isystem $(MOON_HOME)/include -D_GNU_SOURCE $(FEAT_CPPFLAGS)
ifeq ($(NM_FEAT_TLS),1)
CPPFLAGS += -isystem build/compat-openssl/include
endif
ifeq ($(NM_DUMP_LEAKS),1)
CPPFLAGS += -DNM_DUMP_LEAKS
endif

# Mixed optimization: speed-oriented for QuickJS interpreter, size-oriented for cold adapters
DBG_FLAGS := $(if $(filter 1,$(DEBUG) $(SEPARATE_DEBUG)),-g,)
GC_CFLAGS := $(if $(filter 1,$(NM_GC_SECTIONS)),-ffunction-sections -fdata-sections,)
QJS_CFLAGS ?= -O2 $(DBG_FLAGS) -fno-strict-aliasing -fwrapv
HOT_CFLAGS ?= -O2 $(DBG_FLAGS) -fno-strict-aliasing -fwrapv $(GC_CFLAGS)
ADAPTER_CFLAGS ?= -Os $(DBG_FLAGS) -fno-strict-aliasing -fwrapv $(GC_CFLAGS)
ADDON_CFLAGS ?= -Os $(DBG_FLAGS) -fno-strict-aliasing -fwrapv
CFLAGS ?= $(ADAPTER_CFLAGS)

# Update build/flags.stamp at parse time whenever profile, feature flags, or compiler flags change
# so Make never reuses stale objects across profiles.
_NM_FLAGS_STAMP := $(shell mkdir -p build && printf 'PROFILE=%s\nNM_DUMP_LEAKS=%s\nDEBUG=%s\nSEPARATE_DEBUG=%s\nSTRIP=%s\nBC=%s\nCOMP=%s\nGC=%s\nWASM=%s\nAMARO=%s\nSQLITE=%s\nHTTP2=%s\nZLIB=%s\nTLS=%s\nINTL=%s\nADDON=%s\nQJS_CFLAGS=%s\nHOT_CFLAGS=%s\nADAPTER_CFLAGS=%s\nADDON_CFLAGS=%s\nCXXFLAGS=%s\n' \
	'$(PROFILE)' '$(NM_DUMP_LEAKS)' '$(DEBUG)' '$(SEPARATE_DEBUG)' '$(STRIP)' '$(NM_BOOTSTRAP_BYTECODE)' '$(NM_COMPRESS_ASSETS)' '$(NM_GC_SECTIONS)' \
	'$(NM_FEAT_WASM)' '$(NM_FEAT_AMARO)' '$(NM_FEAT_SQLITE)' '$(NM_FEAT_HTTP2)' '$(NM_FEAT_ZLIB)' '$(NM_FEAT_TLS)' '$(NM_FEAT_INTL)' '$(NM_FEAT_ADDON)' \
	'$(QJS_CFLAGS)' '$(HOT_CFLAGS)' '$(ADAPTER_CFLAGS)' '$(ADDON_CFLAGS)' '$(CXXFLAGS)' > build/flags.stamp.tmp && \
	(cmp -s build/flags.stamp.tmp build/flags.stamp 2>/dev/null && rm -f build/flags.stamp.tmp || mv build/flags.stamp.tmp build/flags.stamp))

QJS_OBJ := $(addprefix build/qjs-,quickjs.o cutils.o dtoa.o libregexp.o libunicode.o)

HOST_OBJ := build/host.o build/performance.o build/signals.o build/vm.o build/vm_global.o build/utilities.o \
	build/dns.o build/child.o build/async_hooks.o build/dgram.o build/modules.o build/merve.o \
	build/platform.o build/tty.o build/fs.o build/js_stream.o build/net.o build/buffer.o \
	build/worker.o build/embedded.o

ifeq ($(NM_FEAT_ADDON),1)
HOST_OBJ += build/addon.o
endif
ifeq ($(NM_FEAT_SQLITE),1)
HOST_OBJ += build/sqlite/sqlite3.o build/sqlite.o
endif
ifeq ($(NM_FEAT_WASM),1)
HOST_OBJ += build/wasm.o
endif
ifeq ($(NM_FEAT_INTL),1)
HOST_OBJ += build/intl.o
endif
ifeq ($(NM_FEAT_TLS),1)
HOST_OBJ += build/crypto.o build/tls.o build/x509.o
endif
ifeq ($(NM_FEAT_HTTP2),1)
HOST_OBJ += build/http2.o
endif
ifeq ($(NM_FEAT_ZLIB),1)
HOST_OBJ += build/zlib.o
endif

DISABLED_ARGS :=
ifneq ($(NM_FEAT_TLS),1)
DISABLED_ARGS += --disable crypto --disable tls --disable https
endif
ifneq ($(NM_FEAT_ZLIB),1)
DISABLED_ARGS += --disable zlib
endif
ifneq ($(NM_FEAT_INTL),1)
DISABLED_ARGS += --disable intl
endif
ifneq ($(NM_FEAT_SQLITE),1)
DISABLED_ARGS += --disable sqlite
endif
ifneq ($(NM_FEAT_HTTP2),1)
DISABLED_ARGS += --disable http2
endif
ifneq ($(NM_FEAT_WASM),1)
DISABLED_ARGS += --disable wasm
endif
ifneq ($(NM_FEAT_ADDON),1)
DISABLED_ARGS += --disable addon
endif
ifneq ($(NM_FEAT_AMARO),1)
DISABLED_ARGS += --disable typescript
endif

# Ensure ordering matches original bootstrap expectations where crypto/zlib/intl/tls precede http/web/loader
JS_LIB_FULL := lib/buffer.js lib/events.js lib/path.js lib/process.js lib/warnings.js lib/timers.js lib/trace_events.js \
	lib/async_hooks.js lib/domain.js lib/utilities.js lib/data_url.js lib/stream.js \
	$(if $(filter 1,$(NM_FEAT_TLS)),lib/crypto.js lib/crypto_stream.js lib/webcrypto.js,) lib/readline.js \
	$(if $(filter 1,$(NM_FEAT_ZLIB)),lib/zlib.js lib/zlib_iter.js,) lib/fs.js lib/vfs_real.js lib/vfs.js \
	$(if $(filter 1,$(NM_FEAT_ZLIB)),lib/zip.js,) lib/stream_iter.js \
	$(if $(filter 1,$(NM_FEAT_INTL)),lib/temporal.js,) lib/platform.js \
	$(if $(filter 1,$(NM_FEAT_INTL)),lib/intl.js,) \
	$(if $(filter 1,$(NM_FEAT_SQLITE)),lib/sqlite.js,) lib/diagnostics.js lib/vm.js lib/vm_modules.js \
	lib/repl.js lib/serialization.js lib/child_process.js lib/ipc.js lib/signals.js \
	lib/net.js lib/js_stream.js lib/tty.js lib/stdio.js lib/console.js lib/cluster.js lib/dgram.js lib/dns.js \
	$(if $(filter 1,$(NM_FEAT_TLS)),lib/tls.js,) lib/http.js \
	$(if $(filter 1,$(NM_FEAT_HTTP2)),lib/http2.js,) \
	$(if $(filter 1,$(NM_FEAT_TLS)),lib/https.js,) lib/web.js lib/webstorage.js \
	lib/histogram.js $(if $(filter 1,$(NM_FEAT_WASM)),lib/wasm.js,) lib/worker.js \
	$(if $(filter 1,$(NM_FEAT_ADDON)),lib/addon.js,) lib/websocket.js lib/eventsource.js \
	lib/test.js lib/test_cli.js lib/performance.js \
	$(if $(filter 1,$(NM_FEAT_AMARO)),lib/typescript.js,) lib/options.js lib/env_file.js lib/hooks.js lib/async_loader.js lib/modules/package_map.js lib/modules/helpers.js lib/loader.js

JS_SRC := $(shell find src/runtime src/addon src/sqlite src/wasm src/console src/repl src/serialization src/diagnostics src/readline src/stream src/path src/buffer src/fs src/utilities src/net src/http src/web src/tls src/worker src/http2 src/async_hooks src/zlib src/temporal -name '*.mbt' -o -name moon.pkg)

ENABLED_FEATS := $(shell python3 -c "f=[('wasm',$(NM_FEAT_WASM)),('amaro',$(NM_FEAT_AMARO)),('sqlite',$(NM_FEAT_SQLITE)),('http2',$(NM_FEAT_HTTP2)),('zlib',$(NM_FEAT_ZLIB)),('tls',$(NM_FEAT_TLS)),('intl',$(NM_FEAT_INTL)),('addon',$(NM_FEAT_ADDON))]; print(','.join(k for k,v in f if v))")
DISABLED_FEATS := $(shell python3 -c "f=[('wasm',$(NM_FEAT_WASM)),('amaro',$(NM_FEAT_AMARO)),('sqlite',$(NM_FEAT_SQLITE)),('http2',$(NM_FEAT_HTTP2)),('zlib',$(NM_FEAT_ZLIB)),('tls',$(NM_FEAT_TLS)),('intl',$(NM_FEAT_INTL)),('addon',$(NM_FEAT_ADDON))]; print(','.join(k for k,v in f if not v))")

.PHONY: all diag test deps size-report bench
all: dist/node-mbt
diag:
	$(MAKE) dist/node-mbt-diag NM_DUMP_LEAKS=1 DEBUG=1 STRIP=0
deps: $(if $(filter 1,$(NM_FEAT_WASM)),$(WASM_LIB),) .deps/ready .deps/node-v26.15.0.tar.xz $(if $(filter 1,$(NM_FEAT_TLS)),.deps/openssl-3.5.10.tar.gz,)

.deps/ready: scripts/dependencies.py
	python3 $<
	touch $@

build dist:
	mkdir -p $@

build/quickjs.c: .deps/ready scripts/quickjs.py scripts/quickjs_vm.py scripts/quickjs_vm_modules.py native/vm_modules.inc scripts/quickjs_dates.py scripts/quickjs_async.py scripts/quickjs_buffers.py scripts/quickjs_lengths.py scripts/quickjs_utilities.py scripts/quickjs_dispose.py scripts/quickjs_worker.py scripts/quickjs_wasm.py scripts/quickjs_strings.py scripts/quickjs_json.py | build
	python3 scripts/quickjs.py $(QJS)/quickjs.c $@

build/qjs-quickjs.o: build/quickjs.c build/flags.stamp
	$(CC) $(CPPFLAGS) $(QJS_CFLAGS) -c $< -o $@

build/qjs-%.o: .deps/ready build/flags.stamp | build
	$(CC) $(CPPFLAGS) $(QJS_CFLAGS) -c $(QJS)/$*.c -o $@

build/qjs_compile: native/qjs_compile.c $(QJS_OBJ) build/flags.stamp
	$(CC) $(CPPFLAGS) $(QJS_CFLAGS) $< $(QJS_OBJ) -lm -lpthread -o $@

# Standalone CJS lexer, with no dependency on the Node.js or V8 runtime.
MERVE_FILES := $(addprefix build/merve/,merve.cpp merve.h merve_c.h LICENSE-MIT)
$(MERVE_FILES) &: scripts/build_merve.py .deps/node-v26.15.0.tar.xz | build
	python3 $< --archive .deps/node-v26.15.0.tar.xz --out build/merve

build/merve.o: build/merve/merve.cpp build/merve/merve.h build/flags.stamp
	$(CXX) $(CXXFLAGS) -std=c++20 -Os $(DBG_FLAGS) $(GC_CFLAGS) -c $< -o $@

build/modules.o: CPPFLAGS += -Ibuild/merve
build/modules.o: build/merve/merve_c.h

dist/merve-LICENSE.txt: build/merve/LICENSE-MIT | dist
	cp $< $@

build/intl.o: native/intl.cc native/host.h .deps/ready build/flags.stamp | build
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) -std=c++17 -Wall -Wextra -Os $(DBG_FLAGS) $(GC_CFLAGS) -c $< -o $@

# Only the eight standalone compression translation units are compiled.
# Keep our z_* symbols distinct from system zlib used by other libraries.
.deps/node-v26.15.0.tar.xz: scripts/dependencies.py
	python3 scripts/dependencies.py --upstream

# Match the pinned Node oracle's actual provider implementations, not merely
# the host distribution headers. Libraries remain standalone and static.
NATIVE_DEPS_JOBS ?= 2
.deps/openssl-3.5.10.tar.gz: scripts/dependencies.py
	python3 $< --openssl

build/compat-uv/libuv.a: scripts/build_native_deps.py .deps/node-v26.15.0.tar.xz | build
	python3 $< --kind uv --archive .deps/node-v26.15.0.tar.xz --out build/compat-uv --cc "$(CC)" --ar "$(AR)" --jobs $(NATIVE_DEPS_JOBS)

build/compat-openssl/libssl.a build/compat-openssl/libcrypto.a &: scripts/build_native_deps.py .deps/openssl-3.5.10.tar.gz | build
	python3 $< --kind openssl --archive .deps/openssl-3.5.10.tar.gz --out build/compat-openssl --cc "$(CC)" --ar "$(AR)" --jobs $(NATIVE_DEPS_JOBS)

# Every native adapter sees the same libuv layout; TLS adapters must never
# compile against host OpenSSL headers while linking another provider.
$(filter-out build/embedded.o,$(HOST_OBJ)): build/compat-uv/libuv.a
ifeq ($(NM_FEAT_TLS),1)
$(filter-out build/embedded.o,$(HOST_OBJ)): build/compat-openssl/libssl.a build/compat-openssl/libcrypto.a
endif

build/compat-zlib/libcompat-z.a: scripts/build_zlib.py .deps/node-v26.15.0.tar.xz | build
	python3 $< --archive .deps/node-v26.15.0.tar.xz --out build/compat-zlib --cc "$(CC)" --ar "$(AR)"

HAVE_BROTLI_SHARED_DICTIONARY := $(shell printf '#include <stddef.h>\n#include <brotli/encode.h>\n#include <brotli/decode.h>\nvoid probe(BrotliEncoderState *e, BrotliDecoderState *d) { BrotliEncoderPreparedDictionary *p = BrotliEncoderPrepareDictionary(BROTLI_SHARED_DICTIONARY_RAW, 0, NULL, BROTLI_MAX_QUALITY, NULL, NULL, NULL); (void)BrotliEncoderAttachPreparedDictionary(e, p); BrotliEncoderDestroyPreparedDictionary(p); (void)BrotliDecoderAttachDictionary(d, BROTLI_SHARED_DICTIONARY_RAW, 0, NULL); }\n' | $(CC) $(CPPFLAGS) -x c -fsyntax-only - 2>/dev/null && echo 1 || echo 0)
build/zlib.o: CPPFLAGS += -Ibuild/compat-zlib/include -DZ_PREFIX -DHAVE_BROTLI_SHARED_DICTIONARY=$(HAVE_BROTLI_SHARED_DICTIONARY)
build/zlib.o: build/compat-zlib/libcompat-z.a

ifeq ($(NM_COMPRESS_ASSETS),1)
build/host.o: CPPFLAGS += -Ibuild/compat-zlib/include -DZ_PREFIX
build/host.o: build/compat-zlib/libcompat-z.a
endif

# The archive provides SQLite's standalone amalgamation. Compile only sqlite3.c.
build/sqlite/sqlite3.o: scripts/build_sqlite.py .deps/node-v26.15.0.tar.xz | build
	python3 $< --archive .deps/node-v26.15.0.tar.xz --out build/sqlite --cc "$(CC)"

build/sqlite.o: CPPFLAGS += -Ibuild/sqlite -DSQLITE_ENABLE_SESSION -DSQLITE_ENABLE_PREUPDATE_HOOK
build/sqlite.o: build/sqlite/sqlite3.o native/sqlite_vtab.h

$(WASM_LIB): scripts/dependencies.py
	python3 $< --wasmtime
	touch $@

build/wasm.o: CPPFLAGS += -isystem $(WASM)/include
build/wasm.o: $(WASM_LIB)

# Only the public Node-API declarations are used to build the local ABI.
build/addon/exports.list: scripts/build_addon.py .deps/node-v26.15.0.tar.xz | build
	python3 $< --archive .deps/node-v26.15.0.tar.xz --out build/addon

# Keep addon.o without -ffunction-sections so all exported Node-API symbols
# remain guaranteed GC roots for dynamically loaded .node addons.
build/addon.o: native/addon.c native/host.h .deps/ready build/flags.stamp build/addon/exports.list $(wildcard native/addon*.h) | build
	$(CC) $(CPPFLAGS) -Ibuild/addon $(ADDON_CFLAGS) -Wall -Wextra -Wno-unused-parameter -Werror=implicit-function-declaration -c $< -o $@

build/host.o build/fs.o build/net.o build/buffer.o: ADAPTER_CFLAGS = $(HOT_CFLAGS)
build/host.o: build/flags.stamp
build/net.o build/dgram.o build/child.o: native/net.h
build/tls.o build/x509.o: native/x509.h
build/x509.o: native/x509_private.h
build/crypto.o: native/crypto_work.h native/crypto_kdf.h native/crypto_web.h native/crypto_keygen.h native/crypto_cipher.h native/crypto_stream.h native/x509.h

build/%.o: native/%.c native/host.h .deps/ready build/flags.stamp | build
	$(CC) $(CPPFLAGS) $(ADAPTER_CFLAGS) -Wall -Wextra -Wno-unused-parameter -Werror=implicit-function-declaration -c $< -o $@

.PHONY: check-runtime
check-runtime:
build/runtime.js: check-runtime moon.mod $(JS_SRC) scripts/moon_build_artifact.py | build
	python3 scripts/moon_build_artifact.py --root "$(CURDIR)" --target js --package src/runtime --expect-package f4ah6o/node/runtime --expect-package runtime --out $@

build/bootstrap.js: scripts/bootstrap.py lib/engine.js build/runtime.js $(JS_LIB_FULL) build/flags.stamp | build
	python3 scripts/bootstrap.py --profile "$(PROFILE)" $(DISABLED_ARGS) --out $@ $(JS_LIB_FULL)

build/bootstrap.bc: build/qjs_compile build/bootstrap.js build/flags.stamp
	./build/qjs_compile build/bootstrap.js node.mbt:bootstrap $@

build/bootstrap.bc.z: scripts/compress_asset.py build/bootstrap.bc
	python3 $< build/bootstrap.bc $@

build/bootstrap.js.z: scripts/compress_asset.py build/bootstrap.js
	python3 $< build/bootstrap.js $@

build/amaro/manifest.json: scripts/build_amaro.py scripts/build_sqlite.py scripts/compress_asset.py .deps/node-v26.15.0.tar.xz | build
	python3 $< --archive .deps/node-v26.15.0.tar.xz --out build/amaro

EMBED_DEPS := build/flags.stamp
ifeq ($(NM_BOOTSTRAP_BYTECODE),1)
EMBED_DEPS += $(if $(filter 1,$(NM_COMPRESS_ASSETS)),build/bootstrap.bc.z,build/bootstrap.bc)
else
EMBED_DEPS += $(if $(filter 1,$(NM_COMPRESS_ASSETS)),build/bootstrap.js.z,build/bootstrap.js)
endif
ifeq ($(NM_FEAT_AMARO),1)
EMBED_DEPS += build/amaro/manifest.json
endif

build/embedded.o: native/embedded.S $(EMBED_DEPS)
	$(CC) -x assembler-with-cpp $(CPPFLAGS) -c $< -o $@

build/host.a: $(HOST_OBJ) $(QJS_OBJ) build/flags.stamp
	$(AR) rcs $@.new $(HOST_OBJ) $(QJS_OBJ)
	mv $@.new $@

build/link.flags: scripts/link_flags.py build/flags.stamp $(if $(filter 1,$(NM_FEAT_ADDON)),build/addon/exports.list,)
	python3 $< --out $@ \
		--wasm $(NM_FEAT_WASM) \
		--amaro $(NM_FEAT_AMARO) \
		--sqlite $(NM_FEAT_SQLITE) \
		--http2 $(NM_FEAT_HTTP2) \
		--zlib $(NM_FEAT_ZLIB) \
		--tls $(NM_FEAT_TLS) \
		--intl $(NM_FEAT_INTL) \
		--addon $(NM_FEAT_ADDON) \
		--compress-assets $(NM_COMPRESS_ASSETS) \
		--gc-sections $(NM_GC_SECTIONS)

LINK_DEPS := build/compat-uv/libuv.a $(if $(filter 1,$(NM_FEAT_TLS)),build/compat-openssl/libssl.a build/compat-openssl/libcrypto.a,) build/host.a build/link.flags src/native/moon.pkg $(wildcard src/native/*.mbt) moon.mod scripts/moon_build_artifact.py scripts/manifest.py
ifeq ($(NM_FEAT_WASM),1)
LINK_DEPS += $(WASM_LIB)
endif
ifneq ($(filter 1,$(NM_FEAT_ZLIB) $(NM_COMPRESS_ASSETS)),)
LINK_DEPS += build/compat-zlib/libcompat-z.a
endif

dist/node-mbt: $(LINK_DEPS) | dist dist/merve-LICENSE.txt
ifeq ($(NM_DUMP_LEAKS),1)
	$(error dist/node-mbt is reserved for normal builds; use 'make diag' or 'make dist/node-mbt-diag NM_DUMP_LEAKS=1')
endif
	python3 scripts/moon_build_artifact.py --root "$(CURDIR)" --target native --package src/native --expect-package f4ah6o/node/native --expect-package native --out $@
ifeq ($(SEPARATE_DEBUG),1)
	objcopy --only-keep-debug $@ $@.debug
	strip --strip-unneeded $@
	cd $(dir $@) && objcopy --add-gnu-debuglink=$(notdir $@).debug $(notdir $@)
else ifeq ($(STRIP),1)
	strip --strip-unneeded $@
endif
	python3 scripts/manifest.py --binary $@ --out $@.manifest.json \
		--profile "$(PROFILE)" --link-flags-file build/link.flags \
		--compiler "$(CC)" --compiler-flags "$(ADAPTER_CFLAGS)" \
		--js-libs "$(JS_LIB_FULL)" \
		--enabled-features "$(ENABLED_FEATS)" --disabled-features "$(DISABLED_FEATS)"

dist/node-mbt-diag: $(LINK_DEPS) | dist dist/merve-LICENSE.txt
ifneq ($(NM_DUMP_LEAKS),1)
	$(error dist/node-mbt-diag requires NM_DUMP_LEAKS=1; use 'make diag')
endif
	rm -f $@
	python3 scripts/moon_build_artifact.py --root "$(CURDIR)" --target native --package src/native --expect-package f4ah6o/node/native --expect-package native --out $@

size-report: all
	python3 scripts/size_report.py dist/node-mbt --map build/node-mbt.map

bench: all
	python3 scripts/bench.py --binary dist/node-mbt --startup-runs 30

test: all
	bash tests/scripts_smoke.sh

.PHONY: browser
browser: build/node-mbt.browser.js

build/node-mbt.browser.js: build/runtime.js scripts/browser.py lib/browser.js lib/browser_fs.js lib/data_url.js lib/buffer.js lib/events.js lib/path.js lib/options.js lib/hooks.js lib/modules/helpers.js lib/loader.js
	python3 scripts/browser.py

.PHONY: test-core test-js test-apps upstream-deps test-upstream
test-js:
	moon test --target js

# Check backing storage and teardown in addition to the public Node-API tests.
.PHONY: test-external-strings
test-external-strings: tests/addon/external_string.c build/quickjs.c $(filter-out build/qjs-quickjs.o,$(QJS_OBJ))
ifneq ($(NM_FEAT_ADDON),1)
	$(error test-external-strings requires NM_FEAT_ADDON=1)
endif
	$(CC) $(CPPFLAGS) -Ibuild -O0 -fno-strict-aliasing -fwrapv $(SANITIZE) $< $(filter %.o,$^) -lm -lpthread -ldl -o build/test-external-strings
	build/test-external-strings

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
