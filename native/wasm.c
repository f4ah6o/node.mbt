// Wasmtime C API. A JS realm drives its own stores on the owning thread.
// No WASI linker, process handles, guest native code images or file cache.
#include "host.h"
#include <wasmtime.h>
#include <limits.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

void nm_qjs_wasm_buffer(JSValueConst value, uint8_t *base, int length, int maximum,
                       int (*resize)(void *, int, uint8_t **));
int nm_qjs_interrupt_requested(JSRuntime *rt);
JSValue nm_qjs_managed_shared(JSContext *ctx, uint8_t *data, int length, int maximum);

typedef struct EngineClock {
    wasm_engine_t *engine;
    uv_thread_t thread;
    uv_mutex_t mutex;
    uv_cond_t wake;
    unsigned active;
    unsigned refs;
    int closing;
} EngineClock;

typedef struct Module {
    EngineClock *clock;
    wasmtime_module_t *code;
} Module;

typedef struct Store Store;
typedef struct Entry {
    Store *owner;
    wasmtime_extern_t item;
    JSValue buffer;
    size_t length;
    int maximum;
} Entry;

typedef struct Reference {
    struct Reference *next;
    JSValue value;
    atomic_bool released;
} Reference;
typedef struct Callback {
    Store *store;
    struct Callback *next;
    JSValue fn;
    uint8_t results[];
} Callback;

struct Store {
    EngineClock *clock;
    wasmtime_store_t *store;
    wasmtime_context_t *cx;
    JSRuntime *runtime;
    JSContext *active;
    Entry **entries;
    size_t count;
    size_t capacity;
    unsigned refs;
    Callback *callbacks;
    Reference *references;
    unsigned next_gc;
    JSValue error;
    int failed;
    int stopped;
};

// Shared linear memories are portable across stores only when their
// engine is the same. Stores, JS contexts and callbacks remain thread-local.
static pthread_mutex_t engine_gate = PTHREAD_MUTEX_INITIALIZER;
static EngineClock *process_clock;
static uv_once_t once = UV_ONCE_INIT;
static JSClassID clock_class, module_class, store_class;

static void register_classes(void) {
    JS_NewClassID(&clock_class);
    JS_NewClassID(&module_class);
    JS_NewClassID(&store_class);
}

static JSValue problem(JSContext *ctx, int kind, const char *text, size_t length) {
    JSValue e = JS_NewError(ctx);
    if (JS_IsException(e)) return e;
    JS_DefinePropertyValueStr(ctx, e, "message", JS_NewStringLen(ctx, text, length),
                              JS_PROP_CONFIGURABLE | JS_PROP_WRITABLE);
    JS_DefinePropertyValueStr(ctx, e, "wasmFailure", JS_NewInt32(ctx, kind), JS_PROP_CONFIGURABLE);
    return JS_Throw(ctx, e);
}

static JSValue reject(JSContext *ctx, int kind, const char *text) {
    return problem(ctx, kind, text, strlen(text));
}

static JSValue report(JSContext *ctx, int kind, wasmtime_error_t *err) {
    wasm_name_t message;
    wasmtime_error_message(err, &message);
    JSValue result = problem(ctx, kind, message.data, message.size);
    wasm_name_delete(&message);
    wasmtime_error_delete(err);
    return result;
}

// Wasmtime checks its epoch at calls and loop backedges. The timer thread
// never touches JS, and is asleep while the runtime isn't executing Wasm.
static void tick(void *opaque) {
    EngineClock *clock = opaque;
    uv_mutex_lock(&clock->mutex);
    while (!clock->closing) {
        if (!clock->active) {
            uv_cond_wait(&clock->wake, &clock->mutex);
        } else if (uv_cond_timedwait(&clock->wake, &clock->mutex, 10000000) == UV_ETIMEDOUT) {
            wasmtime_engine_increment_epoch(clock->engine);
        }
    }
    uv_mutex_unlock(&clock->mutex);
}

static void retain_clock(EngineClock *clock) {
    pthread_mutex_lock(&engine_gate);
    ++clock->refs;
    pthread_mutex_unlock(&engine_gate);
}

static void release_clock(EngineClock *clock) {
    pthread_mutex_lock(&engine_gate);
    if (--clock->refs) {
        pthread_mutex_unlock(&engine_gate);
        return;
    }
    process_clock = NULL;
    pthread_mutex_unlock(&engine_gate);
    uv_mutex_lock(&clock->mutex);
    clock->closing = 1;
    uv_cond_signal(&clock->wake);
    uv_mutex_unlock(&clock->mutex);
    uv_thread_join(&clock->thread);
    uv_cond_destroy(&clock->wake);
    uv_mutex_destroy(&clock->mutex);
    wasm_engine_delete(clock->engine);
    free(clock);
}

static void finish_clock(JSRuntime *rt, JSValue value) {
    EngineClock *clock = JS_GetOpaque(value, clock_class);
    if (clock) release_clock(clock);
}

static void finish_module(JSRuntime *rt, JSValue value) {
    Module *module = JS_GetOpaque(value, module_class);
    if (!module) return;
    wasmtime_module_delete(module->code);
    release_clock(module->clock);
    free(module);
}

static EngineClock *create_clock(void) {
    EngineClock *clock = calloc(1, sizeof(*clock));
    if (!clock) return NULL;
    wasm_config_t *config = wasm_config_new();
    // Explicit bounds checks keep trap handling local to this embedded engine.
    wasmtime_config_signals_based_traps_set(config, false);
    wasmtime_config_parallel_compilation_set(config, false);
    // Most CLI workloads instantiate once. Keep validation and bounds checks
    // while avoiding the long optimizing pass on multi-megabyte toolchains.
    wasmtime_config_cranelift_opt_level_set(config, WASMTIME_OPT_LEVEL_NONE);
    wasmtime_config_cranelift_regalloc_algorithm_set(config, WASMTIME_REGALLOC_SINGLE_PASS);
    wasmtime_config_wasm_threads_set(config, true);
    wasmtime_config_shared_memory_set(config, true);
    wasmtime_config_wasm_memory64_set(config, false);
    wasmtime_config_wasm_exceptions_set(config, false);
    wasmtime_config_wasm_gc_set(config, false);
    wasmtime_config_wasm_function_references_set(config, false);
    wasmtime_config_memory_may_move_set(config, false);
    wasmtime_config_epoch_interruption_set(config, true);
    // Baseline register allocation spills more Rust temporaries to the stack.
    // Leave headroom for callbacks inside the native thread's host reserve.
    wasmtime_config_max_wasm_stack_set(config, 1024 * 1024);
    clock->engine = wasm_engine_new_with_config(config);
    if (!clock->engine) goto fail;
    if (uv_mutex_init(&clock->mutex)) goto fail;
    if (uv_cond_init(&clock->wake)) goto fail_mutex;
    if (uv_thread_create(&clock->thread, tick, clock)) goto fail_cond;
    return clock;
fail_cond:
    uv_cond_destroy(&clock->wake);
fail_mutex:
    uv_mutex_destroy(&clock->mutex);
fail:
    if (clock->engine) wasm_engine_delete(clock->engine);
    free(clock);
    return NULL;
}

static JSValue new_clock(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    JSValue handle = JS_NewObjectClass(ctx, clock_class);
    if (JS_IsException(handle)) return handle;
    pthread_mutex_lock(&engine_gate);
    if (!process_clock) process_clock = create_clock();
    EngineClock *clock = process_clock;
    if (clock) ++clock->refs;
    pthread_mutex_unlock(&engine_gate);
    if (!clock) {
        JS_FreeValue(ctx, handle);
        return JS_ThrowInternalError(ctx, "Cannot initialize WebAssembly engine");
    }
    JS_SetOpaque(handle, clock);
    return handle;
}

static JSValue compile_module(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    EngineClock *clock = JS_GetOpaque2(ctx, argv[0], clock_class);
    if (!clock) return JS_EXCEPTION;
    size_t n;
    uint8_t *data = JS_GetArrayBuffer(ctx, &n, argv[1]);
    if (!data) return JS_EXCEPTION;
    if (argc > 2 && JS_ToBool(ctx, argv[2])) {
        wasmtime_error_t *err = wasmtime_module_validate(clock->engine, data, n);
        if (err) {
            wasmtime_error_delete(err);
            return JS_FALSE;
        }
        return JS_TRUE;
    }
    wasmtime_module_t *code = NULL;
    wasmtime_error_t *err = wasmtime_module_new(clock->engine, data, n, &code);
    if (err) return report(ctx, 1, err);
    Module *module = calloc(1, sizeof(*module));
    if (!module) {
        wasmtime_module_delete(code);
        return JS_ThrowOutOfMemory(ctx);
    }
    JSValue handle = JS_NewObjectClass(ctx, module_class);
    if (JS_IsException(handle)) {
        wasmtime_module_delete(code);
        free(module);
        return handle;
    }
    retain_clock(clock);
    module->clock = clock;
    module->code = code;
    JS_SetOpaque(handle, module);
    return handle;
}

static uint8_t value_kind(const wasm_valtype_t *type) {
    wasmtime_valtype_t t;
    wasmtime_valtype_new(type, &t);
    uint8_t kind = t.kind;
    if (kind == WASMTIME_VALTYPE_KIND_REF) {
        if (t.reftype.heaptype.kind == WASMTIME_HEAPTYPE_KIND_FUNC) kind = WASMTIME_FUNCREF;
        else if (t.reftype.heaptype.kind == WASMTIME_HEAPTYPE_KIND_EXTERN) kind = WASMTIME_EXTERNREF;
        else kind = 255;
    }
    wasmtime_valtype_delete(&t);
    return kind;
}

static JSValue value_kinds(JSContext *ctx, const wasm_valtype_vec_t *values) {
    JSValue out = JS_NewArray(ctx);
    if (JS_IsException(out)) return out;
    for (size_t i = 0; i < values->size; ++i) {
        if (JS_DefinePropertyValueUint32(ctx, out, i,
                JS_NewInt32(ctx, value_kind(values->data[i])), JS_PROP_C_W_E) < 0) {
            JS_FreeValue(ctx, out);
            return JS_EXCEPTION;
        }
    }
    return out;
}

static int set(JSContext *ctx, JSValueConst obj, const char *name, JSValue value) {
    if (JS_IsException(value)) return -1;
    return JS_DefinePropertyValueStr(ctx, obj, name, value, JS_PROP_C_W_E);
}

static JSValue describe(JSContext *ctx, const wasm_externtype_t *type) {
    JSValue info = JS_NewObjectProto(ctx, JS_NULL);
    if (JS_IsException(info)) return info;
    wasm_externkind_t kind = wasm_externtype_kind(type);
    if (set(ctx, info, "kind", JS_NewInt32(ctx, kind)) < 0) goto fail;
    if (kind == WASM_EXTERN_FUNC) {
        const wasm_functype_t *f = wasm_externtype_as_functype_const(type);
        if (set(ctx, info, "params", value_kinds(ctx, wasm_functype_params(f))) < 0 ||
            set(ctx, info, "results", value_kinds(ctx, wasm_functype_results(f))) < 0)
            goto fail;
    } else if (kind == WASM_EXTERN_GLOBAL) {
        const wasm_globaltype_t *g = wasm_externtype_as_globaltype_const(type);
        if (set(ctx, info, "value", JS_NewInt32(ctx, value_kind(wasm_globaltype_content(g)))) < 0 ||
            set(ctx, info, "mutable", JS_NewBool(ctx, wasm_globaltype_mutability(g) == WASM_VAR)) < 0)
            goto fail;
    } else if (kind == WASM_EXTERN_MEMORY) {
        const wasm_memorytype_t *m = wasm_externtype_as_memorytype_const(type);
        if (set(ctx, info, "shared", JS_NewBool(ctx, wasmtime_memorytype_isshared(m))) < 0)
            goto fail;
    } else if (kind == WASM_EXTERN_TABLE) {
        const wasm_tabletype_t *t = wasm_externtype_as_tabletype_const(type);
        if (set(ctx, info, "element", JS_NewInt32(ctx, value_kind(wasm_tabletype_element(t)))) < 0)
            goto fail;
    }
    return info;
fail:
    JS_FreeValue(ctx, info);
    return JS_EXCEPTION;
}

static JSValue module_entries(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    Module *module = JS_GetOpaque2(ctx, argv[0], module_class);
    if (!module) return JS_EXCEPTION;
    JSValue out = JS_NewArray(ctx);
    if (JS_IsException(out)) return out;
    int imports = JS_ToBool(ctx, argv[1]);
    wasm_importtype_vec_t in = {0};
    wasm_exporttype_vec_t ex = {0};
    if (imports) wasmtime_module_imports(module->code, &in);
    else wasmtime_module_exports(module->code, &ex);
    for (size_t i = 0; i < (imports ? in.size : ex.size); ++i) {
        const wasm_externtype_t *type = imports ? wasm_importtype_type(in.data[i])
                                                 : wasm_exporttype_type(ex.data[i]);
        const wasm_name_t *name = imports ? wasm_importtype_name(in.data[i])
                                           : wasm_exporttype_name(ex.data[i]);
        JSValue info = describe(ctx, type);
        if (JS_IsException(info)) goto fail;
        if (imports) {
            const wasm_name_t *source = wasm_importtype_module(in.data[i]);
            if (set(ctx, info, "module", JS_NewStringLen(ctx, source->data, source->size)) < 0) {
                JS_FreeValue(ctx, info);
                goto fail;
            }
        }
        if (set(ctx, info, "name", JS_NewStringLen(ctx, name->data, name->size)) < 0) {
            JS_FreeValue(ctx, info);
            goto fail;
        }
        if (JS_DefinePropertyValueUint32(ctx, out, i, info, JS_PROP_C_W_E) < 0) goto fail;
    }
    goto done;
fail:
    JS_FreeValue(ctx, out);
    out = JS_EXCEPTION;
done:
    if (imports) wasm_importtype_vec_delete(&in);
    else wasm_exporttype_vec_delete(&ex);
    return out;
}

static void release_store(Store *store) {
    if (--store->refs) return;
    for (size_t i = 0; i < store->count; ++i) {
        wasmtime_extern_delete(&store->entries[i]->item);
        free(store->entries[i]);
    }
    free(store->entries);
    wasmtime_store_delete(store->store);
    while (store->references) {
        Reference *ref = store->references;
        store->references = ref->next;
        free(ref);
    }
    while (store->callbacks) {
        Callback *cb = store->callbacks;
        store->callbacks = cb->next;
        free(cb);
    }
    release_clock(store->clock);
    free(store);
}

static void mark_store(JSRuntime *rt, JSValueConst holder, JS_MarkFunc *mark) {
    Store *store = JS_GetOpaque(holder, store_class);
    if (!store) return;
    JS_MarkValue(rt, store->error, mark);
    for (Callback *cb = store->callbacks; cb; cb = cb->next)
        JS_MarkValue(rt, cb->fn, mark);
    for (Reference *ref = store->references; ref; ref = ref->next)
        JS_MarkValue(rt, ref->value, mark);
    for (size_t i = 0; i < store->count; ++i)
        JS_MarkValue(rt, store->entries[i]->buffer, mark);
}

static void finish_store(JSRuntime *rt, JSValue holder) {
    Store *store = JS_GetOpaque(holder, store_class);
    if (!store) return;
    // A raw .buffer may outlive all the JS wrappers. Only its native backing
    // store remains live then. In particular, callbacks are not hidden roots.
    JS_FreeValueRT(rt, store->error);
    for (Callback *cb = store->callbacks; cb; cb = cb->next)
        JS_FreeValueRT(rt, cb->fn);
    for (Reference *ref = store->references; ref; ref = ref->next)
        JS_FreeValueRT(rt, ref->value);
    for (size_t i = 0; i < store->count; ++i)
        JS_FreeValueRT(rt, store->entries[i]->buffer);
    release_store(store);
}

static wasmtime_error_t *deadline(const wasmtime_context_t *ctx, void *opaque, uint64_t *delta,
                                  wasmtime_update_deadline_kind_t *kind) {
    Store *store = opaque;
    if (nm_qjs_interrupt_requested(store->runtime)) {
        store->stopped = 1;
        return wasmtime_error_new("WebAssembly execution interrupted");
    }
    *kind = WASMTIME_UPDATE_DEADLINE_CONTINUE;
    *delta = 1;
    return NULL;
}

static JSValue new_store(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    EngineClock *clock = JS_GetOpaque2(ctx, argv[0], clock_class);
    if (!clock) return JS_EXCEPTION;
    Store *store = calloc(1, sizeof(*store));
    if (!store) return JS_ThrowOutOfMemory(ctx);
    store->store = wasmtime_store_new(clock->engine, NULL, NULL);
    if (!store->store) {
        free(store);
        return JS_ThrowOutOfMemory(ctx);
    }
    store->cx = wasmtime_store_context(store->store);
    store->clock = clock;
    retain_clock(clock);
    store->refs = 1;
    store->runtime = JS_GetRuntime(ctx);
    store->error = JS_UNDEFINED;
    // QuickJS represents byte lengths with signed 32-bit integers.
    wasmtime_store_limiter(store->store, INT32_MAX, -1, -1, -1, -1);
    wasmtime_store_epoch_deadline_callback(store->store, deadline, store, NULL);
    wasmtime_context_set_epoch_deadline(store->cx, 1);
    JSValue handle = JS_NewObjectClass(ctx, store_class);
    if (JS_IsException(handle)) {
        release_store(store);
        return handle;
    }
    JS_SetOpaque(handle, store);
    return handle;
}

static int same_item(const wasmtime_extern_t *a, const wasmtime_extern_t *b) {
    if (a->kind != b->kind) return 0;
    switch (a->kind) {
        case WASMTIME_EXTERN_FUNC:
            return !memcmp(&a->of.func, &b->of.func, sizeof(a->of.func));
        case WASMTIME_EXTERN_GLOBAL:
            return !memcmp(&a->of.global, &b->of.global, sizeof(a->of.global));
        case WASMTIME_EXTERN_TABLE:
            return !memcmp(&a->of.table, &b->of.table, sizeof(a->of.table));
        case WASMTIME_EXTERN_MEMORY:
            return !memcmp(&a->of.memory, &b->of.memory, sizeof(a->of.memory));
        default:
            return 0;
    }
}

static JSValue intern(JSContext *ctx, Store *store, wasmtime_extern_t item) {
    if (item.kind > WASMTIME_EXTERN_SHAREDMEMORY) {
        wasmtime_extern_delete(&item);
        return reject(ctx, 4, "WebAssembly export type");
    }
    for (size_t i = 0; i < store->count; ++i) {
        if (same_item(&store->entries[i]->item, &item)) {
            wasmtime_extern_delete(&item);
            return JS_NewUint32(ctx, i);
        }
    }
    if (store->count == store->capacity) {
        size_t count = store->capacity ? store->capacity * 2 : 8;
        if (count > INT32_MAX) goto fail;
        Entry **entries = realloc(store->entries, count * sizeof(*entries));
        if (!entries) goto fail;
        store->entries = entries;
        store->capacity = count;
    }
    Entry *entry = calloc(1, sizeof(*entry));
    if (!entry) goto fail;
    entry->owner = store;
    entry->item = item;
    entry->maximum = -1;
    entry->buffer = JS_UNDEFINED;
    store->entries[store->count] = entry;
    return JS_NewUint32(ctx, store->count++);
fail:
    wasmtime_extern_delete(&item);
    return JS_ThrowOutOfMemory(ctx);
}

static Entry *lookup(JSContext *ctx, Store *store, JSValueConst key, int kind) {
    uint32_t i;
    if (JS_ToUint32(ctx, &i, key)) return NULL;
    if (i >= store->count || (kind >= 0 && store->entries[i]->item.kind != kind)) {
        JS_ThrowTypeError(ctx, "Invalid WebAssembly handle");
        return NULL;
    }
    return store->entries[i];
}

// QuickJS's SAB codec and the Worker queue retain a raw data pointer. Keep
// the corresponding Wasmtime reference alive even after its original store
// and thread exit. Ordinary SABs have their own inline header in buffer.c.
typedef struct Shared {
    struct Shared *next;
    EngineClock *clock;
    wasmtime_sharedmemory_t *memory;
    uint8_t *base;
    size_t references;
} Shared;

static pthread_mutex_t shared_gate = PTHREAD_MUTEX_INITIALIZER;
static Shared *shared_list;
static atomic_uint shared_count;

static Shared **find_shared(void *bytes) {
    Shared **slot = &shared_list;
    while (*slot && (*slot)->base != bytes) slot = &(*slot)->next;
    return slot;
}

int nm_wasm_shared_retain(void *bytes) {
    if (!atomic_load(&shared_count)) return 0;
    pthread_mutex_lock(&shared_gate);
    Shared *item = *find_shared(bytes);
    if (item) ++item->references;
    pthread_mutex_unlock(&shared_gate);
    return item != NULL;
}

int nm_wasm_shared_release(void *bytes) {
    if (!atomic_load(&shared_count)) return 0;
    pthread_mutex_lock(&shared_gate);
    Shared **slot = find_shared(bytes);
    Shared *item = *slot;
    if (!item || --item->references) {
        pthread_mutex_unlock(&shared_gate);
        return item != NULL;
    }
    *slot = item->next;
    atomic_fetch_sub(&shared_count, 1);
    pthread_mutex_unlock(&shared_gate);
    wasmtime_sharedmemory_delete(item->memory);
    release_clock(item->clock);
    free(item);
    return 1;
}

int nm_wasm_shared_length(void *bytes, int desired) {
    if (!atomic_load(&shared_count)) return -2;
    pthread_mutex_lock(&shared_gate);
    Shared *item = *find_shared(bytes);
    int result = -2;
    if (item) {
        size_t size = wasmtime_sharedmemory_data_size(item->memory);
        result = size <= INT32_MAX ? (int)size : -1;
        if (desired >= 0 && desired != result) {
            if ((size_t)desired < size || desired % 65536) {
                result = -1;
            } else {
                uint64_t old;
                wasmtime_error_t *err = wasmtime_sharedmemory_grow(
                    item->memory, ((size_t)desired - size) / 65536, &old);
                if (err) {
                    wasmtime_error_delete(err);
                    result = -1;
                } else {
                    result = desired;
                }
            }
        }
    }
    pthread_mutex_unlock(&shared_gate);
    return result;
}

static JSValue share_buffer(JSContext *ctx, Entry *entry, int length) {
    wasmtime_sharedmemory_t *memory = entry->item.of.sharedmemory;
    uint8_t *bytes = wasmtime_sharedmemory_data(memory);
    if (!bytes) return reject(ctx, 4, "WebAssembly shared memory without a base address");
    pthread_mutex_lock(&shared_gate);
    Shared *item = *find_shared(bytes);
    if (!item) {
        item = calloc(1, sizeof(*item));
        if (!item) {
            pthread_mutex_unlock(&shared_gate);
            return JS_ThrowOutOfMemory(ctx);
        }
        item->clock = entry->owner->clock;
        retain_clock(item->clock);
        item->memory = wasmtime_sharedmemory_clone(memory);
        item->base = bytes;
        item->next = shared_list;
        shared_list = item;
        atomic_fetch_add(&shared_count, 1);
    }
    // Hold a temporary reference while the constructor invokes sab_dup.
    ++item->references;
    pthread_mutex_unlock(&shared_gate);
    JSValue buffer = nm_qjs_managed_shared(ctx, bytes, length, entry->maximum);
    nm_wasm_shared_release(bytes);
    return buffer;
}

static JSContext *enter(Store *store, JSContext *ctx) {
    JSContext *previous = store->active;
    store->active = ctx;
    EngineClock *clock = store->clock;
    uv_mutex_lock(&clock->mutex);
    if (!clock->active++) uv_cond_signal(&clock->wake);
    uv_mutex_unlock(&clock->mutex);
    return previous;
}

static void release_buffer(JSRuntime *rt, void *opaque, void *data) {
    // QuickJS calls a finalizer again with NULL after detaching a buffer.
    if (data) release_store(((Entry *)opaque)->owner);
}

static void drop_buffer(JSContext *ctx, Entry *entry) {
    if (entry->item.kind != WASMTIME_EXTERN_SHAREDMEMORY)
        JS_DetachArrayBuffer(ctx, entry->buffer);
    JS_FreeValue(ctx, entry->buffer);
    entry->buffer = JS_UNDEFINED;
}

static uint8_t *memory_base(Entry *entry) {
    static uint8_t empty;
    uint8_t *data = wasmtime_memory_data(entry->owner->cx, &entry->item.of.memory);
    return data ? data : &empty;
}

static int resize_memory(void *opaque, int length, uint8_t **data) {
    Entry *entry = opaque;
    if ((size_t)length < entry->length || length % 65536) return -1;
    uint64_t delta = ((size_t)length - entry->length) / 65536, old;
    wasmtime_error_t *err = wasmtime_memory_grow(entry->owner->cx, &entry->item.of.memory, delta, &old);
    if (err) {
        wasmtime_error_delete(err);
        return -1;
    }
    entry->length = length;
    *data = memory_base(entry);
    return 0;
}

static void update_buffer(Entry *entry, size_t size) {
    entry->length = size;
    nm_qjs_wasm_buffer(entry->buffer, memory_base(entry), (int)size, entry->maximum, resize_memory);
}

static void refresh_buffers(Store *store) {
    for (size_t i = 0; i < store->count; ++i) {
        Entry *entry = store->entries[i];
        if (JS_IsUndefined(entry->buffer)) continue;
        if (entry->item.kind == WASMTIME_EXTERN_SHAREDMEMORY) {
            size_t n = wasmtime_sharedmemory_data_size(entry->item.of.sharedmemory);
            if (n != entry->length && entry->maximum < 0) drop_buffer(store->active, entry);
            continue;
        }
        size_t n = wasmtime_memory_data_size(store->cx, &entry->item.of.memory);
        if (n == entry->length) continue;
        if (entry->maximum >= 0) update_buffer(entry, n);
        else drop_buffer(store->active, entry);
    }
}

static void leave(Store *store, JSContext *previous) {
    EngineClock *clock = store->clock;
    uv_mutex_lock(&clock->mutex);
    --clock->active;
    uv_mutex_unlock(&clock->mutex);
    refresh_buffers(store);
    store->active = previous;
}

static JSValue failure(JSContext *ctx, Store *store, wasmtime_error_t *err, wasm_trap_t *trap,
                       int kind) {
    if (store->failed || store->stopped) {
        if (err) wasmtime_error_delete(err);
        if (trap) wasm_trap_delete(trap);
        JSValue original = store->error;
        store->error = JS_UNDEFINED;
        store->failed = 0;
        if (store->stopped) {
            JS_FreeValue(ctx, original);
            store->stopped = 0;
            JS_ThrowInternalError(ctx, "WebAssembly execution interrupted");
            JS_SetUncatchableException(ctx, 1);
            return JS_EXCEPTION;
        }
        return JS_Throw(ctx, original);
    }
    if (err) return report(ctx, kind, err);
    wasm_message_t message;
    wasm_trap_message(trap, &message);
    size_t size = message.size;
    if (size && !message.data[size - 1]) --size;
    JSValue result = problem(ctx, 3, message.data, size);
    wasm_byte_vec_delete(&message);
    wasm_trap_delete(trap);
    return result;
}

static void released_ref(void *opaque) {
    Reference *ref = opaque;
    atomic_store_explicit(&ref->released, true, memory_order_release);
}

// Wasmtime may report dropped external references while sweeping its heap.
// Reclaim JS roots only on the owning thread, outside a Wasmtime callback.
static void sweep_refs(JSContext *ctx, Store *store) {
    Reference **slot = &store->references;
    while (*slot) {
        Reference *ref = *slot;
        if (!atomic_load_explicit(&ref->released, memory_order_acquire)) {
            slot = &ref->next;
            continue;
        }
        *slot = ref->next;
        JS_FreeValue(ctx, ref->value);
        free(ref);
    }
}

static int from_js(JSContext *ctx, Store *store, uint8_t kind, JSValueConst x, wasmtime_val_t *out) {
    out->kind = kind;
    switch (kind) {
        case WASMTIME_I32:
            return JS_ToInt32(ctx, &out->of.i32, x);
        case WASMTIME_I64:
            return JS_ToBigInt64(ctx, &out->of.i64, x);
        case WASMTIME_F32: {
            double d;
            if (JS_ToFloat64(ctx, &d, x)) return -1;
            out->of.f32 = (float)d;
            return 0;
        }
        case WASMTIME_F64:
            return JS_ToFloat64(ctx, &out->of.f64, x);
        case WASMTIME_FUNCREF: {
            if (JS_IsNull(x)) {
                out->of.funcref = (wasmtime_func_t){0};
                return 0;
            }
            Entry *f = lookup(ctx, store, x, WASMTIME_EXTERN_FUNC);
            if (!f) return -1;
            out->of.funcref = f->item.of.func;
            return 0;
        }
        case WASMTIME_EXTERNREF: {
            if (JS_IsNull(x)) {
                wasmtime_externref_set_null(&out->of.externref);
                return 0;
            }
            if (++store->next_gc == 256) {
                store->next_gc = 0;
                wasmtime_error_t *err = wasmtime_context_gc(store->cx);
                if (err) {
                    report(ctx, 3, err);
                    return -1;
                }
                sweep_refs(ctx, store);
            }
            Reference *ref = calloc(1, sizeof(*ref));
            if (!ref) break;
            atomic_init(&ref->released, false);
            ref->next = store->references;
            ref->value = JS_DupValue(ctx, x);
            store->references = ref;
            if (!wasmtime_externref_new(store->cx, ref, released_ref, &out->of.externref)) {
                released_ref(ref);
                break;
            }
            return 0;
        }
        default:
            JS_ThrowTypeError(ctx, "Unsupported WebAssembly value type");
            return -1;
    }
    JS_ThrowOutOfMemory(ctx);
    return -1;
}

static JSValue to_js(JSContext *ctx, Store *store, const wasmtime_val_t *value) {
    switch (value->kind) {
        case WASMTIME_I32: return JS_NewInt32(ctx, value->of.i32);
        case WASMTIME_I64: return JS_NewBigInt64(ctx, value->of.i64);
        case WASMTIME_F32: return JS_NewFloat64(ctx, value->of.f32);
        case WASMTIME_F64: return JS_NewFloat64(ctx, value->of.f64);
        case WASMTIME_FUNCREF:
            if (!value->of.funcref.store_id) return JS_NULL;
            return intern(ctx, store, (wasmtime_extern_t){
                .kind = WASMTIME_EXTERN_FUNC, .of.func = value->of.funcref
            });
        case WASMTIME_EXTERNREF: {
            if (wasmtime_externref_is_null(&value->of.externref)) return JS_NULL;
            Reference *ref = wasmtime_externref_data(store->cx, &value->of.externref);
            if (!ref) return JS_ThrowTypeError(ctx, "Unknown WebAssembly externref");
            return JS_DupValue(ctx, ref->value);
        }
        default: return JS_ThrowTypeError(ctx, "Unsupported WebAssembly value type");
    }
}

static wasm_trap_t *invoke_js(void *opaque, wasmtime_caller_t *caller,
                              const wasmtime_val_t *args, size_t nargs,
                              wasmtime_val_t *results, size_t nresults) {
    Callback *cb = opaque;
    Store *store = cb->store;
    JSContext *ctx = store->active;
    wasmtime_context_t *previous = store->cx;
    store->cx = wasmtime_caller_context(caller);
    refresh_buffers(store);
    JSValue small[8];
    JSValue *argv = nargs <= 8 ? small : malloc(nargs * sizeof(*argv));
    JSValue answer = JS_EXCEPTION;
    size_t filled = 0;
    if (!argv) {
        JS_ThrowOutOfMemory(ctx);
        goto done;
    }
    for (size_t i = 0; i < nargs; ++i) {
        argv[i] = to_js(ctx, store, &args[i]);
        if (JS_IsException(argv[i])) goto done;
        ++filled;
    }
    answer = JS_Call(ctx, cb->fn, JS_UNDEFINED, nargs, argv);
    if (JS_IsException(answer)) goto done;
    for (size_t i = 0; i < nresults; ++i) {
        JSValue value = JS_GetPropertyUint32(ctx, answer, i);
        if (JS_IsException(value) || from_js(ctx, store, cb->results[i], value, &results[i])) {
            JS_FreeValue(ctx, value);
            JS_FreeValue(ctx, answer);
            answer = JS_EXCEPTION;
            for (size_t j = 0; j < i; ++j) wasmtime_val_unroot(&results[j]);
            goto done;
        }
        JS_FreeValue(ctx, value);
    }
done:
    for (size_t i = 0; i < filled; ++i) JS_FreeValue(ctx, argv[i]);
    if (argv != small) free(argv);
    store->cx = previous;
    if (JS_IsException(answer)) {
        store->failed = 1;
        store->error = JS_GetException(ctx);
        const char *msg = "exception in WebAssembly import";
        return wasmtime_trap_new(msg, strlen(msg));
    }
    JS_FreeValue(ctx, answer);
    return NULL;
}

static int make_callback(JSContext *ctx, Store *store, const wasm_functype_t *type,
                         JSValueConst fn, wasmtime_extern_t *item) {
    const wasm_valtype_vec_t *results = wasm_functype_results(type);
    Callback *cb = calloc(1, sizeof(*cb) + results->size);
    if (!cb) {
        JS_ThrowOutOfMemory(ctx);
        return -1;
    }
    cb->store = store;
    cb->fn = JS_DupValue(ctx, fn);
    cb->next = store->callbacks;
    store->callbacks = cb;
    for (size_t i = 0; i < results->size; ++i)
        cb->results[i] = value_kind(results->data[i]);
    item->kind = WASMTIME_EXTERN_FUNC;
    wasmtime_func_new(store->cx, type, invoke_js, cb, NULL, &item->of.func);
    return 0;
}

// A JS program may insert an exported function into another instance's
// table. Wasmtime indices are store-local. Only the signature may be reused
// here, and only for two stores belonging to the same engine.
static JSValue bridge(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    Store *target = JS_GetOpaque2(ctx, argv[0], store_class);
    if (!target) return JS_EXCEPTION;
    Store *source = JS_GetOpaque2(ctx, argv[1], store_class);
    if (!source) return JS_EXCEPTION;
    if (target->clock != source->clock) return reject(ctx, 2, "Incompatible WebAssembly engines");
    Entry *entry = lookup(ctx, source, argv[2], WASMTIME_EXTERN_FUNC);
    if (!entry) return JS_EXCEPTION;
    wasm_functype_t *type = wasmtime_func_type(source->cx, &entry->item.of.func);
    wasmtime_extern_t item;
    int failed = make_callback(ctx, target, type, argv[3], &item);
    wasm_functype_delete(type);
    if (failed) return JS_EXCEPTION;
    return intern(ctx, target, item);
}

static JSValue new_instance(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    Store *store = JS_GetOpaque2(ctx, argv[0], store_class);
    if (!store) return JS_EXCEPTION;
    Module *module = JS_GetOpaque2(ctx, argv[1], module_class);
    if (!module) return JS_EXCEPTION;
    if (store->clock != module->clock) return reject(ctx, 2, "Incompatible WebAssembly engines");
    wasm_importtype_vec_t types;
    wasmtime_module_imports(module->code, &types);
    JSValue answer = JS_EXCEPTION;
    wasmtime_extern_t *imports = calloc(types.size ? types.size : 1, sizeof(*imports));
    if (!imports) {
        JS_ThrowOutOfMemory(ctx);
        goto done;
    }
    for (size_t i = 0; i < types.size; ++i) {
        const wasm_externtype_t *type = wasm_importtype_type(types.data[i]);
        int kind = wasm_externtype_kind(type);
        JSValue arg = JS_GetPropertyUint32(ctx, argv[2], i);
        if (JS_IsException(arg)) goto done;
        if (kind == WASM_EXTERN_FUNC && JS_IsFunction(ctx, arg)) {
            int failed = make_callback(ctx, store, wasm_externtype_as_functype_const(type),
                                       arg, &imports[i]);
            JS_FreeValue(ctx, arg);
            if (failed) goto done;
        } else {
            if (kind == WASM_EXTERN_MEMORY &&
                wasmtime_memorytype_isshared(wasm_externtype_as_memorytype_const(type)))
                kind = WASMTIME_EXTERN_SHAREDMEMORY;
            Entry *entry = lookup(ctx, store, arg, kind);
            JS_FreeValue(ctx, arg);
            if (!entry) goto done;
            imports[i] = entry->item;
        }
    }
    wasmtime_instance_t instance;
    wasm_trap_t *trap = NULL;
    JSContext *previous = enter(store, ctx);
    wasmtime_error_t *err = wasmtime_instance_new(store->cx, module->code, imports, types.size,
                                                  &instance, &trap);
    leave(store, previous);
    if (err || trap) {
        answer = failure(ctx, store, err, trap, 2);
        goto done;
    }
    answer = JS_NewArray(ctx);
    if (JS_IsException(answer)) goto done;
    for (size_t i = 0;; ++i) {
        wasmtime_extern_t item;
        char *name;
        size_t n;
        if (!wasmtime_instance_export_nth(store->cx, &instance, i, &name, &n, &item)) break;
        JSValue value = intern(ctx, store, item);
        if (JS_IsException(value) ||
            JS_DefinePropertyValueUint32(ctx, answer, i, value, JS_PROP_C_W_E) < 0) {
            JS_FreeValue(ctx, answer);
            answer = JS_EXCEPTION;
            break;
        }
    }
done:
    free(imports);
    wasm_importtype_vec_delete(&types);
    return answer;
}

static JSValue item_type(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    Store *store = JS_GetOpaque2(ctx, argv[0], store_class);
    if (!store) return JS_EXCEPTION;
    Entry *entry = lookup(ctx, store, argv[1], -1);
    if (!entry) return JS_EXCEPTION;
    wasm_externtype_t *type = wasmtime_extern_type(store->cx, &entry->item);
    JSValue info = describe(ctx, type);
    wasm_externtype_delete(type);
    return info;
}

static JSValue call_func(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    Store *store = JS_GetOpaque2(ctx, argv[0], store_class);
    if (!store) return JS_EXCEPTION;
    Entry *entry = lookup(ctx, store, argv[1], WASMTIME_EXTERN_FUNC);
    if (!entry) return JS_EXCEPTION;
    wasmtime_func_t *fn = &entry->item.of.func;
    wasm_functype_t *type = wasmtime_func_type(store->cx, fn);
    const wasm_valtype_vec_t *params = wasm_functype_params(type);
    size_t n = params->size, m = wasm_functype_results(type)->size;
    wasmtime_val_t small[8];
    wasmtime_val_t *values = n + m <= 8 ? small : calloc(n + m, sizeof(*values));
    JSValue result = JS_EXCEPTION;
    size_t roots = 0;
    if (!values) {
        JS_ThrowOutOfMemory(ctx);
        goto done;
    }
    for (size_t i = 0; i < n; ++i) {
        JSValue value = JS_GetPropertyUint32(ctx, argv[2], i);
        if (JS_IsException(value)) goto done;
        int failed = from_js(ctx, store, value_kind(params->data[i]), value, &values[i]);
        JS_FreeValue(ctx, value);
        if (failed) goto done;
        ++roots;
    }
    wasm_trap_t *trap = NULL;
    JSContext *previous = enter(store, ctx);
    wasmtime_error_t *err = wasmtime_func_call(store->cx, fn, values, n, values + n, m, &trap);
    leave(store, previous);
    if (err || trap) {
        result = failure(ctx, store, err, trap, 3);
        goto done;
    }
    roots += m;
    if (m == 0) {
        result = JS_UNDEFINED;
    } else if (m == 1) {
        result = to_js(ctx, store, &values[n]);
    } else {
        result = JS_NewArray(ctx);
        if (JS_IsException(result)) goto done;
        for (size_t i = 0; i < m; ++i) {
            JSValue item = to_js(ctx, store, &values[n + i]);
            if (JS_IsException(item) ||
                JS_DefinePropertyValueUint32(ctx, result, i, item, JS_PROP_C_W_E) < 0) {
                JS_FreeValue(ctx, result);
                result = JS_EXCEPTION;
                break;
            }
        }
    }
done:
    for (size_t i = 0; i < roots; ++i) wasmtime_val_unroot(&values[i]);
    if (values != small) free(values);
    wasm_functype_delete(type);
    return result;
}

static JSValue new_memory(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    Store *store = JS_GetOpaque2(ctx, argv[0], store_class);
    if (!store) return JS_EXCEPTION;
    uint32_t initial, maximum;
    if (JS_ToUint32(ctx, &initial, argv[1]) || JS_ToUint32(ctx, &maximum, argv[2]))
        return JS_EXCEPTION;
    bool shared = argc > 3 && JS_ToBool(ctx, argv[3]);
    if (shared && maximum > INT32_MAX / 65536)
        return reject(ctx, 4, "WebAssembly shared memory above QuickJS limit");
    wasm_memorytype_t *type;
    wasmtime_error_t *err = wasmtime_memorytype_new(initial, maximum != UINT32_MAX,
        maximum, false, shared, 16, &type);
    if (err) return report(ctx, 5, err);
    wasmtime_extern_t item = { .kind = WASMTIME_EXTERN_MEMORY };
    if (shared) {
        item.kind = WASMTIME_EXTERN_SHAREDMEMORY;
        err = wasmtime_sharedmemory_new(store->clock->engine, type, &item.of.sharedmemory);
    } else {
        err = wasmtime_memory_new(store->cx, type, &item.of.memory);
    }
    wasm_memorytype_delete(type);
    if (err) return report(ctx, 5, err);
    return intern(ctx, store, item);
}

static int shared_maximum(const wasmtime_sharedmemory_t *memory) {
    wasm_memorytype_t *type = wasmtime_sharedmemory_type(memory);
    uint64_t pages;
    bool bounded = wasmtime_memorytype_maximum(type, &pages);
    wasm_memorytype_delete(type);
    return bounded && pages <= INT32_MAX / 65536 ? (int)(pages * 65536) : -1;
}

static JSValue adopt_shared(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    Store *store = JS_GetOpaque2(ctx, argv[0], store_class);
    if (!store) return JS_EXCEPTION;
    size_t length;
    uint8_t *data = JS_GetArrayBuffer(ctx, &length, argv[1]);
    if (!data) return JS_EXCEPTION;
    pthread_mutex_lock(&shared_gate);
    Shared *item = *find_shared(data);
    wasmtime_sharedmemory_t *memory = item && item->clock == store->clock
        ? wasmtime_sharedmemory_clone(item->memory) : NULL;
    pthread_mutex_unlock(&shared_gate);
    if (!memory) return JS_ThrowTypeError(ctx, "Expected shared WebAssembly memory");
    wasmtime_extern_t value = { .kind = WASMTIME_EXTERN_SHAREDMEMORY, .of.sharedmemory = memory };
    JSValue key = intern(ctx, store, value);
    if (JS_IsException(key)) return key;
    Entry *entry = lookup(ctx, store, key, WASMTIME_EXTERN_SHAREDMEMORY);
    if (!entry) return JS_EXCEPTION;
    entry->buffer = JS_DupValue(ctx, argv[1]);
    entry->length = length;
    entry->maximum = JS_ToBool(ctx, argv[2]) ? shared_maximum(memory) : -1;
    return key;
}

static JSValue shared_memory_op(JSContext *ctx, Entry *entry, int argc, JSValueConst *argv) {
    wasmtime_sharedmemory_t *memory = entry->item.of.sharedmemory;
    if (argc >= 3 && JS_IsBool(argv[2])) {
        int maximum = -1;
        if (JS_ToBool(ctx, argv[2])) {
            maximum = shared_maximum(memory);
            if (maximum < 0)
                return reject(ctx, 4, "WebAssembly.Memory.toResizableBuffer above QuickJS limit");
        }
        if (entry->maximum != maximum && !JS_IsUndefined(entry->buffer)) drop_buffer(ctx, entry);
        entry->maximum = maximum;
    } else if (argc >= 3) {
        uint32_t delta;
        if (JS_ToUint32(ctx, &delta, argv[2])) return JS_EXCEPTION;
        uint64_t old;
        pthread_mutex_lock(&shared_gate);
        wasmtime_error_t *err = wasmtime_sharedmemory_grow(memory, delta, &old);
        pthread_mutex_unlock(&shared_gate);
        if (err) return report(ctx, 5, err);
        if (entry->maximum < 0 && !JS_IsUndefined(entry->buffer)) drop_buffer(ctx, entry);
        return JS_NewUint32(ctx, old);
    }
    size_t length = wasmtime_sharedmemory_data_size(memory);
    if (length > INT32_MAX) return reject(ctx, 4, "WebAssembly shared memory above QuickJS limit");
    if (entry->maximum < 0 && entry->length != length && !JS_IsUndefined(entry->buffer))
        drop_buffer(ctx, entry);
    if (JS_IsUndefined(entry->buffer)) {
        JSValue buffer = share_buffer(ctx, entry, (int)length);
        if (JS_IsException(buffer)) return buffer;
        entry->buffer = buffer;
        entry->length = length;
    }
    return JS_DupValue(ctx, entry->buffer);
}

static JSValue memory_op(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    Store *store = JS_GetOpaque2(ctx, argv[0], store_class);
    if (!store) return JS_EXCEPTION;
    Entry *entry = lookup(ctx, store, argv[1], -1);
    if (!entry) return JS_EXCEPTION;
    if (entry->item.kind == WASMTIME_EXTERN_SHAREDMEMORY)
        return shared_memory_op(ctx, entry, argc, argv);
    if (entry->item.kind != WASMTIME_EXTERN_MEMORY)
        return JS_ThrowTypeError(ctx, "Invalid WebAssembly memory");
    wasmtime_memory_t *memory = &entry->item.of.memory;
    if (argc >= 3 && JS_IsBool(argv[2])) {
        int maximum = -1;
        if (JS_ToBool(ctx, argv[2])) {
            wasm_memorytype_t *type = wasmtime_memory_type(store->cx, memory);
            uint64_t pages;
            bool has_maximum = wasmtime_memorytype_maximum(type, &pages);
            wasm_memorytype_delete(type);
            if (!has_maximum)
                return JS_ThrowTypeError(ctx, "WebAssembly.Memory.toResizableBuffer(): Memory must have a maximum");
            if (pages > INT32_MAX / 65536)
                return reject(ctx, 4, "WebAssembly.Memory.toResizableBuffer above QuickJS limit");
            maximum = (int)(pages * 65536);
        }
        if (entry->maximum != maximum && !JS_IsUndefined(entry->buffer)) drop_buffer(ctx, entry);
        entry->maximum = maximum;
    } else if (argc >= 3) {
        uint32_t delta;
        if (JS_ToUint32(ctx, &delta, argv[2])) return JS_EXCEPTION;
        uint64_t before;
        wasmtime_error_t *err = wasmtime_memory_grow(store->cx, memory, delta, &before);
        if (err) return report(ctx, 5, err);
        if (!JS_IsUndefined(entry->buffer)) {
            if (entry->maximum >= 0) update_buffer(entry, wasmtime_memory_data_size(store->cx, memory));
            else drop_buffer(ctx, entry);
        }
        return JS_NewUint32(ctx, before);
    }
    if (JS_IsUndefined(entry->buffer)) {
        size_t length = wasmtime_memory_data_size(store->cx, memory);
        if (length > INT32_MAX) return JS_ThrowRangeError(ctx, "WebAssembly memory exceeds QuickJS limit");
        JSValue buffer = JS_NewArrayBuffer(ctx, memory_base(entry), length, release_buffer, entry, 0);
        if (JS_IsException(buffer)) return buffer;
        ++store->refs;
        entry->buffer = buffer;
        update_buffer(entry, length);
    }
    return JS_DupValue(ctx, entry->buffer);
}

static wasm_valtype_t *js_type(int kind) {
    switch (kind) {
        case WASMTIME_I32: return wasm_valtype_new_i32();
        case WASMTIME_I64: return wasm_valtype_new_i64();
        case WASMTIME_F32: return wasm_valtype_new_f32();
        case WASMTIME_F64: return wasm_valtype_new_f64();
        case WASMTIME_FUNCREF: return wasm_valtype_new_funcref();
        case WASMTIME_EXTERNREF: return wasm_valtype_new_externref();
        default: return NULL;
    }
}

static JSValue new_global(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    Store *store = JS_GetOpaque2(ctx, argv[0], store_class);
    if (!store) return JS_EXCEPTION;
    int kind;
    if (JS_ToInt32(ctx, &kind, argv[1])) return JS_EXCEPTION;
    wasm_valtype_t *value_type = js_type(kind);
    if (!value_type) return JS_ThrowTypeError(ctx, "Unknown WebAssembly global type");
    wasm_globaltype_t *type = wasm_globaltype_new(value_type, JS_ToBool(ctx, argv[2]) ? WASM_VAR : WASM_CONST);
    wasmtime_val_t initial;
    if (from_js(ctx, store, kind, argv[3], &initial)) {
        wasm_globaltype_delete(type);
        return JS_EXCEPTION;
    }
    wasmtime_extern_t item = { .kind = WASMTIME_EXTERN_GLOBAL };
    wasmtime_error_t *err = wasmtime_global_new(store->cx, type, &initial, &item.of.global);
    wasmtime_val_unroot(&initial);
    wasm_globaltype_delete(type);
    if (err) return report(ctx, 2, err);
    return intern(ctx, store, item);
}

static JSValue global_op(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    Store *store = JS_GetOpaque2(ctx, argv[0], store_class);
    if (!store) return JS_EXCEPTION;
    Entry *entry = lookup(ctx, store, argv[1], WASMTIME_EXTERN_GLOBAL);
    if (!entry) return JS_EXCEPTION;
    wasmtime_global_t *global = &entry->item.of.global;
    wasmtime_val_t value;
    if (argc >= 3) {
        wasm_globaltype_t *type = wasmtime_global_type(store->cx, global);
        uint8_t kind = value_kind(wasm_globaltype_content(type));
        wasm_globaltype_delete(type);
        if (from_js(ctx, store, kind, argv[2], &value)) return JS_EXCEPTION;
        wasmtime_error_t *err = wasmtime_global_set(store->cx, global, &value);
        wasmtime_val_unroot(&value);
        if (err) return report(ctx, 2, err);
        return JS_UNDEFINED;
    }
    wasmtime_global_get(store->cx, global, &value);
    JSValue result = to_js(ctx, store, &value);
    wasmtime_val_unroot(&value);
    return result;
}

static JSValue new_table(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    Store *store = JS_GetOpaque2(ctx, argv[0], store_class);
    if (!store) return JS_EXCEPTION;
    int kind;
    wasm_limits_t limits;
    if (JS_ToInt32(ctx, &kind, argv[1]) || JS_ToUint32(ctx, &limits.min, argv[2]) ||
        JS_ToUint32(ctx, &limits.max, argv[3])) return JS_EXCEPTION;
    if (kind != WASMTIME_FUNCREF && kind != WASMTIME_EXTERNREF)
        return JS_ThrowTypeError(ctx, "Unknown WebAssembly table element type");
    wasmtime_val_t initial;
    if (from_js(ctx, store, kind, argv[4], &initial)) return JS_EXCEPTION;
    wasm_tabletype_t *type = wasm_tabletype_new(js_type(kind), &limits);
    wasmtime_extern_t item = { .kind = WASMTIME_EXTERN_TABLE };
    wasmtime_error_t *err = wasmtime_table_new(store->cx, type, &initial, &item.of.table);
    wasmtime_val_unroot(&initial);
    wasm_tabletype_delete(type);
    if (err) return report(ctx, 5, err);
    return intern(ctx, store, item);
}

static JSValue table_op(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    Store *store = JS_GetOpaque2(ctx, argv[0], store_class);
    if (!store) return JS_EXCEPTION;
    Entry *entry = lookup(ctx, store, argv[1], WASMTIME_EXTERN_TABLE);
    if (!entry) return JS_EXCEPTION;
    wasmtime_table_t *table = &entry->item.of.table;
    if (argc == 2) return JS_NewUint32(ctx, wasmtime_table_size(store->cx, table));
    uint32_t index;
    if (JS_ToUint32(ctx, &index, argv[2])) return JS_EXCEPTION;
    wasmtime_val_t value;
    if (argc == 3) {
        if (!wasmtime_table_get(store->cx, table, index, &value))
            return JS_ThrowRangeError(ctx, "WebAssembly.Table index out of bounds");
        JSValue result = to_js(ctx, store, &value);
        wasmtime_val_unroot(&value);
        return result;
    }
    wasm_tabletype_t *type = wasmtime_table_type(store->cx, table);
    uint8_t kind = value_kind(wasm_tabletype_element(type));
    wasm_tabletype_delete(type);
    if (from_js(ctx, store, kind, argv[3], &value)) return JS_EXCEPTION;
    uint64_t before;
    wasmtime_error_t *err = argc == 4
        ? wasmtime_table_set(store->cx, table, index, &value)
        : wasmtime_table_grow(store->cx, table, index, &value, &before);
    wasmtime_val_unroot(&value);
    if (err) return report(ctx, 5, err);
    return argc == 4 ? JS_UNDEFINED : JS_NewUint32(ctx, before);
}

int nm_install_wasm(JSContext *ctx, JSValueConst host) {
    uv_once(&once, register_classes);
    JSClassDef clock_def = { .class_name = "WasmClock", .finalizer = finish_clock };
    JSClassDef module_def = { .class_name = "WasmModule", .finalizer = finish_module };
    JSClassDef store_def = { .class_name = "WasmStore", .finalizer = finish_store,
                             .gc_mark = mark_store };
    JSRuntime *rt = JS_GetRuntime(ctx);
    if ((!JS_IsRegisteredClass(rt, clock_class) && JS_NewClass(rt, clock_class, &clock_def) < 0) ||
        (!JS_IsRegisteredClass(rt, module_class) && JS_NewClass(rt, module_class, &module_def) < 0) ||
        (!JS_IsRegisteredClass(rt, store_class) && JS_NewClass(rt, store_class, &store_def) < 0))
        return -1;
    if (nm_bind(ctx, host, "wasmClock", new_clock, 0) < 0 ||
        nm_bind(ctx, host, "wasmModule", compile_module, 2) < 0 ||
        nm_bind(ctx, host, "wasmEntries", module_entries, 2) < 0 ||
        nm_bind(ctx, host, "wasmStore", new_store, 1) < 0 ||
        nm_bind(ctx, host, "wasmInstance", new_instance, 3) < 0 ||
        nm_bind(ctx, host, "wasmType", item_type, 2) < 0 ||
        nm_bind(ctx, host, "wasmCall", call_func, 3) < 0 ||
        nm_bind(ctx, host, "wasmBridge", bridge, 4) < 0 ||
        nm_bind(ctx, host, "wasmNewMemory", new_memory, 4) < 0 ||
        nm_bind(ctx, host, "wasmAdoptMemory", adopt_shared, 3) < 0 ||
        nm_bind(ctx, host, "wasmMemory", memory_op, 2) < 0 ||
        nm_bind(ctx, host, "wasmNewGlobal", new_global, 4) < 0 ||
        nm_bind(ctx, host, "wasmGlobal", global_op, 2) < 0 ||
        nm_bind(ctx, host, "wasmNewTable", new_table, 5) < 0 ||
        nm_bind(ctx, host, "wasmTable", table_op, 2) < 0)
        return -1;
    return 0;
}
