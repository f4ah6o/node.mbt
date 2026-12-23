// One context and one libuv loop per runtime. Only native completions enter
// the queue. Calling into JS is always a separate step driven by MoonBit.
#include "host.h"
#include <moonbit.h>
#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

extern const char nm_bootstrap[], nm_bootstrap_end[];
extern const char nm_amaro[], nm_amaro_end[];
extern char **environ;

// Process milestones are shared by all worker contexts. Capture the first
// engine's real QuickJS startup, using the same monotonic clock as H.now().
static uv_once_t origin_once = UV_ONCE_INIT, engine_once = UV_ONCE_INIT;
static uv_once_t context_once = UV_ONCE_INIT, bootstrap_once = UV_ONCE_INIT;
static double process_start, process_epoch, engine_start, context_start, bootstrap_complete;

static double monotonic_ms(void) {
    return (double)uv_hrtime() / 1e6;
}

static void record_origin(void) {
    uv_timeval64_t wall;
    process_start = monotonic_ms();
    if (uv_gettimeofday(&wall) == 0)
        process_epoch = (double)wall.tv_sec * 1000.0 + wall.tv_usec / 1000.0;
}

static void record_engine(void) { engine_start = monotonic_ms(); }
static void record_context(void) { context_start = monotonic_ms(); }
static void record_bootstrap(void) { bootstrap_complete = monotonic_ms(); }

typedef struct Completion {
    struct Completion *next;
    JSValue fn;
    int argc;
    JSValue argv[];
} Completion;

typedef struct Rejected {
    struct Rejected *next;
    JSValue promise, reason;
    int handled;
    uint64_t id;
} Rejected;

typedef struct {
    JSRuntime *rt;
    JSContext *ctx;
    JSValue runtime;
    ModuleStore *modules;
    Rejected *rejections, *last_rejection;
    uint64_t rejection_count;
    uv_loop_t loop;
    uv_timer_t timeout;
    Completion *first, *last;
    int status, stopped, closing, initialized;
} Engine;

uv_loop_t *nm_loop(JSContext *ctx) {
    Engine *engine = JS_GetContextOpaque(ctx);
    return &engine->loop;
}

void nm_enqueue(JSContext *ctx, JSValueConst fn, int argc, JSValueConst *argv) {
    Engine *e = JS_GetContextOpaque(ctx);
    if (e->closing || e->stopped) return;
    Completion *task = malloc(sizeof(*task) + sizeof(JSValue) * (size_t)argc);
    if (!task) {
        e->status = 1;
        e->stopped = 1;
        fputs("node.mbt: out of memory queuing completion\n", stderr);
        return;
    }
    task->next = NULL;
    task->fn = JS_DupValue(ctx, fn);
    task->argc = argc;
    for (int i = 0; i < argc; i++) task->argv[i] = JS_DupValue(ctx, argv[i]);
    if (e->last) e->last->next = task;
    else e->first = task;
    e->last = task;
}

static void free_task(JSContext *ctx, Completion *task) {
    JS_FreeValue(ctx, task->fn);
    for (int i = 0; i < task->argc; i++) JS_FreeValue(ctx, task->argv[i]);
    free(task);
}

int nm_bind(JSContext *ctx, JSValueConst host, const char *name, JSCFunction *fn, int arity) {
    JSValue func = JS_NewCFunction(ctx, fn, name, arity);
    if (JS_IsException(func)) return -1;
    return JS_SetPropertyStr(ctx, host, name, func) < 0 ? -1 : 0;
}

static void setstr(JSContext *ctx, JSValueConst obj, const char *key, const char *s) {
    JS_SetPropertyStr(ctx, obj, key, JS_NewString(ctx, s));
}

JSValue nm_error(JSContext *ctx, int rc, const char *syscall, const char *path) {
    JSValue err = JS_NewError(ctx);
    const char *code = uv_err_name(rc);
    const char *reason = uv_strerror(rc);
    char *message = NULL;
    if (asprintf(&message, "%s: %s, %s%s%s%s", code, reason, syscall,
                 path ? " '" : "", path ? path : "", path ? "'" : "") >= 0) {
        JS_DefinePropertyValueStr(ctx, err, "message", JS_NewString(ctx, message),
                                  JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
        free(message);
    }
    JS_SetPropertyStr(ctx, err, "errno", JS_NewInt32(ctx, rc));
    setstr(ctx, err, "code", code);
    setstr(ctx, err, "syscall", syscall);
    if (path) setstr(ctx, err, "path", path);
    return err;
}

static JSValue call_runtime(Engine *e, const char *name, int argc, JSValueConst *argv) {
    JSValue fn = JS_GetPropertyStr(e->ctx, e->runtime, name);
    if (JS_IsException(fn)) return fn;
    JSValue result = JS_Call(e->ctx, fn, e->runtime, argc, argv);
    JS_FreeValue(e->ctx, fn);
    return result;
}

ModuleStore *nm_modules(JSContext *ctx) {
    return ((Engine *)JS_GetContextOpaque(ctx))->modules;
}

JSValue nm_call(JSContext *ctx, const char *name, int argc, JSValueConst *argv) {
    return call_runtime(JS_GetContextOpaque(ctx), name, argc, argv);
}

static void free_rejection(JSContext *ctx, Rejected *item) {
    JS_FreeValue(ctx, item->promise);
    JS_FreeValue(ctx, item->reason);
    free(item);
}

static int drop_pending_rejection(JSContext *ctx, JSValueConst promise) {
    Engine *e = JS_GetContextOpaque(ctx);
    Rejected *previous = NULL;
    for (Rejected **slot = &e->rejections; *slot;) {
        Rejected *item = *slot;
        if (JS_VALUE_GET_PTR(item->promise) == JS_VALUE_GET_PTR(promise)) {
            *slot = item->next;
            if (item == e->last_rejection) e->last_rejection = previous;
            free_rejection(ctx, item);
            return 1;
        }
        previous = item;
        slot = &item->next;
    }
    return 0;
}

void nm_mark_handled(JSContext *ctx, JSValueConst promise) {
    drop_pending_rejection(ctx, promise);
}

static void track_rejection(JSContext *ctx, JSValueConst promise, JSValueConst reason,
                            JS_BOOL handled, void *opaque) {
    Engine *e = opaque;
    if (e->stopped || e->closing) return;
    // A catch installed after the notification is observable too. Do not
    // enter JS while the engine is attaching a reaction to the promise.
    if (handled && drop_pending_rejection(ctx, promise)) return;
    Rejected *item = malloc(sizeof(*item));
    if (!item) { e->stopped = e->status = 1; return; }
    item->promise = JS_DupValue(ctx, promise);
    item->handled = handled;
    item->id = handled ? 0 : ++e->rejection_count;
    item->reason = handled ? JS_UNDEFINED : JS_DupValue(ctx, reason);
    item->next = NULL;
    if (e->last_rejection) e->last_rejection->next = item;
    else e->rejections = item;
    e->last_rejection = item;
}

static void report(JSContext *ctx, JSValueConst value) {
    Engine *e = JS_GetContextOpaque(ctx);
    if (e && JS_IsObject(e->runtime) && JS_IsError(ctx, value)) {
        JSValue rendered = call_runtime(e, "formatUncaught", 1, &value);
        const char *formatted = JS_IsString(rendered) ? JS_ToCString(ctx, rendered) : NULL;
        if (formatted) {
            fprintf(stderr, "%s\n", formatted);
            JS_FreeCString(ctx, formatted);
            JS_FreeValue(ctx, rendered);
            return;
        }
        JS_FreeValue(ctx, rendered);
        if (JS_HasException(ctx)) JS_FreeValue(ctx, JS_GetException(ctx));
    }
    const char *text = JS_ToCString(ctx, value);
    fprintf(stderr, "%s\n", text ? text : "Uncaught JavaScript exception");
    if (JS_IsObject(value)) {
        JSValue stack = JS_GetPropertyStr(ctx, value, "stack");
        if (JS_IsString(stack)) {
            const char *s = JS_ToCString(ctx, stack);
            const char *rest = s;
            if (s && text && !strncmp(s, text, strlen(text)) &&
                (s[strlen(text)] == '\n' || !s[strlen(text)])) {
                rest += strlen(text);
                if (*rest == '\n') ++rest;
            }
            if (rest && *rest) fprintf(stderr, "%s%s", rest, rest[strlen(rest)-1] == '\n' ? "" : "\n");
            JS_FreeCString(ctx, s);
        }
        JS_FreeValue(ctx, stack);
    }
    JS_FreeCString(ctx, text);
}

static void finish_error(Engine *e, JSValueConst error, int status) {
    JSContext *ctx = e->ctx;
    if (e->stopped) return;
    if (!nm_worker_error(ctx, error)) {
        report(ctx, error);
        if (JS_IsObject(e->runtime)) {
            // Preserve the original exception if the trace writer fails.
            JSValue result = call_runtime(e, "flushTraces", 0, NULL);
            if (JS_IsException(result)) JS_FreeValue(ctx, JS_GetException(ctx));
            JS_FreeValue(ctx, result);
        }
    }
    e->stopped = 1;
    e->status = status;
}

static void exception(Engine *e) {
    int status = 1;
    JSContext *ctx = e->ctx;
    JSValue error = JS_GetException(ctx);
    JS_SetUncatchableException(ctx, 0);
    if (!e->stopped && JS_IsObject(e->runtime)) {
        JSValue handled = call_runtime(e, "uncaught", 1, &error);
        if (JS_IsException(handled)) {
            JS_FreeValue(ctx, error);
            error = JS_GetException(ctx);
            status = 7; // An uncaught exception handler itself threw.
        } else if (JS_ToBool(ctx, handled) > 0) {
            JS_FreeValue(ctx, handled);
            JS_FreeValue(ctx, error);
            return;
        }
        JS_FreeValue(ctx, handled);
    }
    finish_error(e, error, status);
    JS_FreeValue(ctx, error);
}

int32_t nm_rejection(Engine *e) {
    Rejected *item = e->rejections;
    if (!item) return 0;
    e->rejections = item->next;
    if (!e->rejections) e->last_rejection = NULL;
    JSValue args[] = { item->reason, item->promise, JS_NewFloat64(e->ctx, (double)item->id) };
    JSValue handled = item->handled
        ? call_runtime(e, "rejectionHandled", 1, &item->promise)
        : call_runtime(e, "rejection", 3, args);
    if (JS_IsException(handled)) exception(e);
    JS_FreeValue(e->ctx, handled);
    free_rejection(e->ctx, item);
    return 1;
}

#define BINDING(name) static JSValue name(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv)

BINDING(host_now) {
    return JS_NewFloat64(ctx, monotonic_ms());
}

BINDING(host_cwd) {
    char *cwd = getcwd(NULL, 0);
    if (!cwd) return JS_Throw(ctx, nm_error(ctx, -errno, "getcwd", NULL));
    JSValue val = JS_NewString(ctx, cwd);
    free(cwd);
    return val;
}

BINDING(host_fatal) {
    finish_error(JS_GetContextOpaque(ctx), argv[0], JS_ToBool(ctx, argv[1]) ? 7 : 1);
    return JS_UNDEFINED;
}

BINDING(host_exit) {
    Engine *e = JS_GetContextOpaque(ctx);
    int code;
    if (JS_ToInt32(ctx, &code, argv[0]) < 0) return JS_EXCEPTION;
    e->stopped = 1;
    e->status = code;
    JS_Throw(ctx, JS_NULL);
    JS_SetUncatchableException(ctx, 1);
    return JS_EXCEPTION;
}

BINDING(host_write) {
    int fd;
    if (JS_ToInt32(ctx, &fd, argv[0]) < 0) return JS_EXCEPTION;
    size_t len, off = 0, total;
    JSValue buf = JS_UNDEFINED;
    const char *s = NULL;
    if (JS_IsString(argv[1])) {
        s = JS_ToCStringLen(ctx, &len, argv[1]);
        if (!s) return JS_EXCEPTION;
    } else {
        buf = JS_GetTypedArrayBuffer(ctx, argv[1], &off, &len, NULL);
        if (JS_IsException(buf)) return buf;
        const uint8_t *base = JS_GetArrayBuffer(ctx, &total, buf);
        if (!base || off > total || len > total - off) {
            JS_FreeValue(ctx, buf);
            return JS_ThrowTypeError(ctx, "Invalid byte span");
        }
        s = (const char *)base + off;
    }
    size_t pos = 0;
    int error = 0;
    while (pos < len) {
        ssize_t n = write(fd, s + pos, len - pos);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) { error = n < 0 ? -errno : UV_EIO; break; }
        pos += (size_t)n;
    }
    if (JS_IsString(argv[1])) JS_FreeCString(ctx, s);
    JS_FreeValue(ctx, buf);
    if (error) return JS_Throw(ctx, nm_error(ctx, error, "write", NULL));
    return JS_NewInt64(ctx, (int64_t)pos);
}

// Keep script file names distinct for stack frames and relative import().
BINDING(host_eval) {
    size_t len;
    const char *source = JS_ToCStringLen(ctx, &len, argv[0]);
    if (!source) return JS_EXCEPTION;
    const char *filename = JS_ToCString(ctx, argv[1]);
    int flags = JS_EVAL_TYPE_GLOBAL;
    if (argc > 2 && JS_ToBool(ctx, argv[2])) flags |= JS_EVAL_FLAG_COMPILE_ONLY;
    JSValue result = filename ? JS_Eval(ctx, source, len, filename, flags) : JS_EXCEPTION;
    if (flags & JS_EVAL_FLAG_COMPILE_ONLY && !JS_IsException(result)) {
        JS_FreeValue(ctx, result);
        result = JS_UNDEFINED;
    }
    JS_FreeCString(ctx, filename);
    JS_FreeCString(ctx, source);
    return result;
}

static const char *path_arg(JSContext *ctx, JSValueConst arg) {
    size_t length;
    const char *s = JS_ToCStringLen(ctx, &length, arg);
    if (s && strlen(s) != length) {
        JS_FreeCString(ctx, s);
        JS_ThrowTypeError(ctx, "Path contains a null byte");
        return NULL;
    }
    return s;
}

BINDING(host_kind) {
    const char *path = path_arg(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    struct stat st;
    int rc = stat(path, &st);
    JS_FreeCString(ctx, path);
    return JS_NewInt32(ctx, rc ? 0 : S_ISDIR(st.st_mode) ? 2 : 1);
}

BINDING(host_realpath) {
    const char *path = path_arg(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    char *actual = realpath(path, NULL);
    JSValue result = actual ? JS_NewString(ctx, actual)
        : JS_Throw(ctx, nm_error(ctx, -errno, "realpath", path));
    JS_FreeCString(ctx, path);
    free(actual);
    return result;
}

BINDING(host_read_text) {
    const char *path = path_arg(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    FILE *f = strcmp(path, "-") == 0 ? stdin : fopen(path, "rb");
    int err = f ? 0 : -errno;
    char *bytes = NULL;
    size_t size = 0, cap = 0;
    while (f) {
        if (size == cap) {
            size_t next = cap ? cap * 2 : 16384;
            char *tmp = next > cap ? realloc(bytes, next) : NULL;
            if (!tmp) { err = UV_ENOMEM; break; }
            bytes = tmp;
            cap = next;
        }
        size_t n = fread(bytes + size, 1, cap - size, f);
        size += n;
        if (!n) { if (ferror(f)) err = -errno; break; }
    }
    if (f && f != stdin) fclose(f);
    JSValue result = err ? JS_Throw(ctx, nm_error(ctx, err, f ? "read" : "open", path))
                         : JS_NewStringLen(ctx, bytes, size);
    free(bytes);
    JS_FreeCString(ctx, path);
    return result;
}

BINDING(host_gc) {
    nm_force_gc(ctx);
    return JS_UNDEFINED;
}

// Keep the Wasm parser bytes in read-only memory until a typed input is seen.
static JSValue host_amaro(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    return JS_NewStringLen(ctx, nm_amaro, nm_amaro_end - nm_amaro);
}

static JSValue environment(JSContext *ctx) {
    JSValue obj = JS_NewObject(ctx);
    for (char **entry = environ; *entry; entry++) {
        const char *eq = strchr(*entry, '=');
        if (!eq) continue;
        JSAtom key = JS_NewAtomLen(ctx, *entry, eq - *entry);
        JS_DefinePropertyValue(ctx, obj, key, JS_NewString(ctx, eq + 1), JS_PROP_C_W_E);
        JS_FreeAtom(ctx, key);
    }
    return obj;
}

static int bindings(JSContext *ctx, JSValueConst host) {
    if (JS_SetPropertyStr(ctx, host, "processStart", JS_NewFloat64(ctx, process_start)) < 0 ||
        JS_SetPropertyStr(ctx, host, "processEpoch", JS_NewFloat64(ctx, process_epoch)) < 0 ||
        JS_SetPropertyStr(ctx, host, "engineStart", JS_NewFloat64(ctx, engine_start)) < 0 ||
        JS_SetPropertyStr(ctx, host, "contextStart", JS_NewFloat64(ctx, context_start)) < 0)
        return -1;
    if (nm_install_async_hooks(ctx, host) < 0) return -1;
    if (nm_install_dgram(ctx, host) < 0) return -1;
    if (nm_install_http2(ctx, host) < 0) return -1;
    if (nm_install_zlib(ctx, host) < 0) return -1;
    if (nm_install_child(ctx, host) < 0) return -1;
    if (nm_install_dns(ctx, host) < 0) return -1;
    if (nm_install_utilities(ctx, host) < 0) return -1;
    if (nm_install_crypto(ctx, host) < 0) return -1;
    if (nm_install_intl(ctx, host) < 0) return -1;
    if (nm_install_signals(ctx, host) < 0) return -1;
    if (nm_install_wasm(ctx, host) < 0) return -1;
    if (nm_install_sqlite(ctx, host) < 0) return -1;
    if (nm_install_addon(ctx, host) < 0) return -1;
    if (nm_install_buffer(ctx, host) < 0) return -1;
    if (nm_install_platform(ctx, host) < 0) return -1;
    if (nm_install_performance(ctx, host) < 0) return -1;
    if (nm_install_worker(ctx, host) < 0) return -1;
    if (nm_install_vm(ctx, host) < 0) return -1;
    if (nm_install_tls(ctx, host) < 0) return -1;
    Engine *e = JS_GetContextOpaque(ctx);
    e->modules = nm_install_modules(ctx, host);
    if (!e->modules) return -1;
    struct { const char *name; JSCFunction *fn; int arity; } methods[] = {
        {"amaro", host_amaro, 0}, {"gc", host_gc, 0}, {"now", host_now, 0}, {"cwd", host_cwd, 0}, {"write", host_write, 2},
        {"fatal", host_fatal, 2}, {"exit", host_exit, 1}, {"readText", host_read_text, 1}, {"eval", host_eval, 2},
        {"kind", host_kind, 1}, {"realpath", host_realpath, 1}
    };
    for (size_t i = 0; i < sizeof(methods)/sizeof(methods[0]); i++)
        if (nm_bind(ctx, host, methods[i].name, methods[i].fn, methods[i].arity) < 0) return -1;
    JS_SetPropertyStr(ctx, host, "env", environment(ctx));
    JS_SetPropertyStr(ctx, host, "pid", JS_NewInt32(ctx, getpid()));
    JS_SetPropertyStr(ctx, host, "ppid", JS_NewInt32(ctx, getppid()));
    setstr(ctx, host, "uvVersion", uv_version_string());
    if (nm_install_fs(ctx, host) < 0) return -1;
    if (nm_install_js_stream(ctx, host) < 0) return -1;
    if (nm_install_net(ctx, host) < 0) return -1;
    return 0;
}

static void dispose(void *opaque) {
    Engine *e = opaque;
    if (e->closing) return;
    e->closing = 1;
    if (e->ctx) nm_shutdown_addon(e->ctx);
    if (e->ctx) nm_shutdown_performance(e->ctx);
    if (e->ctx) nm_shutdown_dgram(e->ctx);
    if (e->ctx) nm_shutdown_zlib(e->ctx);
    if (e->ctx) nm_shutdown_child(e->ctx);
    if (e->ctx) nm_shutdown_dns(e->ctx);
    if (e->ctx) nm_shutdown_signals(e->ctx);
    if (e->ctx) nm_shutdown_worker(e->ctx);
    if (e->ctx) nm_shutdown_fs(e->ctx);
    if (e->ctx) nm_shutdown_net(e->ctx);
    if (e->initialized) {
        uv_close((uv_handle_t *)&e->timeout, NULL);
        uv_run(&e->loop, UV_RUN_DEFAULT);
        int uv_rc = uv_loop_close(&e->loop);
        if (uv_rc != 0) {
            fprintf(stderr, "node-mbt: uv_loop_close returned %d (%s)\n", uv_rc, uv_strerror(uv_rc));
            fflush(stderr);
        }
#ifdef NM_DUMP_LEAKS
        else {
            fprintf(stderr, "node-mbt: uv_loop_close returned 0 (OK)\n");
            fflush(stderr);
        }
#endif
    }
    if (e->ctx) {
        while (e->first) {
            Completion *next = e->first->next;
            free_task(e->ctx, e->first);
            e->first = next;
        }
        while (e->rejections) {
            Rejected *item = e->rejections;
            e->rejections = item->next;
            free_rejection(e->ctx, item);
        }
        nm_free_addon(e->ctx);
        nm_free_modules(e->ctx, e->modules);
        JS_FreeValue(e->ctx, e->runtime);
        JS_FreeContext(e->ctx);
    }
    if (e->rt) JS_FreeRuntime(e->rt);
}

Engine *nm_open(moonbit_bytes_t args) {
    signal(SIGPIPE, SIG_IGN);
    return nm_open_raw((const char *)args, Moonbit_array_length(args));
}

void *nm_open_raw(const char *args, size_t length) {
    uv_once(&origin_once, record_origin);
    Engine *e = calloc(1, sizeof(Engine));
    if (!e) return NULL;
    e->runtime = JS_UNDEFINED;
    e->stopped = e->status = 1;
    if (uv_loop_init(&e->loop) || uv_timer_init(&e->loop, &e->timeout)) return e;
    e->initialized = 1;
    if (uv_loop_configure(&e->loop, UV_METRICS_IDLE_TIME) != 0) return e;
    uv_once(&engine_once, record_engine);
    e->rt = JS_NewRuntime();
    if (!e->rt) return e;
    JS_SetMaxStackSize(e->rt, 4 * 1024 * 1024);
    JSContext *ctx = e->ctx = JS_NewContext(e->rt);
    if (!ctx) return e;
    uv_once(&context_once, record_context);
    JS_SetContextOpaque(ctx, e);
    JS_SetHostPromiseRejectionTracker(e->rt, track_rejection, e);
    e->stopped = e->status = 0;
    JSValue host = JS_NewObject(ctx);
    JSValue json = JS_ParseJSON(ctx, args, length, "<argv>");
    if (JS_IsException(json) || JS_SetPropertyStr(ctx, host, "argv", json) < 0 ||
        bindings(ctx, host) < 0) {
        JS_FreeValue(ctx, host);
        exception(e);
        return e;
    }
    JSValue factory = JS_Eval(ctx, nm_bootstrap, nm_bootstrap_end - nm_bootstrap,
                              "node.mbt:bootstrap", JS_EVAL_TYPE_GLOBAL);
    if (!JS_IsException(factory))
        e->runtime = JS_Call(ctx, factory, JS_UNDEFINED, 1, &host);
    if (JS_IsObject(e->runtime)) {
        uv_once(&bootstrap_once, record_bootstrap);
        if (JS_SetPropertyStr(ctx, host, "bootstrapComplete", JS_NewFloat64(ctx, bootstrap_complete)) < 0) {
            JS_FreeValue(ctx, e->runtime);
            e->runtime = JS_EXCEPTION;
        }
    }
    JS_FreeValue(ctx, host);
    JS_FreeValue(ctx, factory);
    if (!JS_IsObject(e->runtime)) exception(e);
    return e;
}

int32_t nm_stopped(Engine *e) { return !e || e->stopped || nm_worker_cancelled(); }
int32_t nm_alive(Engine *e) {
    // The entry script and its microtasks have finished. Even an empty
    // loop has a start time when beforeExit listeners run.
    nm_worker_loop_started();
    return e->first || uv_loop_alive(&e->loop);
}

int32_t nm_invoke(Engine *e, moonbit_bytes_t stage) {
    if (e->stopped) return 0;
    char name[32];
    size_t length = Moonbit_array_length(stage);
    if (length >= sizeof(name)) { e->stopped = e->status = 1; return 0; }
    memcpy(name, stage, length);
    name[length] = 0;
    JSValue result = call_runtime(e, name, 0, NULL);
    int32_t rc = 0;
    if (JS_IsException(result) || JS_ToInt32(e->ctx, &rc, result) < 0) exception(e);
    JS_FreeValue(e->ctx, result);
    return rc;
}

int32_t nm_job(Engine *e) {
    JSContext *ctx;
    int ret = JS_ExecutePendingJob(e->rt, &ctx);
    if (ret < 0) exception(e);
    return ret != 0;
}

static void wake(uv_timer_t *timer) { (void)timer; }

void nm_poll(Engine *e, int32_t timeout) {
    if (e->first || timeout == 0) {
        // A queued JS immediate is work even without an active native
        // handle. Keep libuv alive for this turn so its check phase and
        // per-loop counters advance before the JS callbacks run.
        int wake_turn = !uv_loop_alive(&e->loop);
        if (wake_turn) uv_timer_start(&e->timeout, wake, 0, 0);
        uv_run(&e->loop, UV_RUN_NOWAIT);
        if (wake_turn) uv_timer_stop(&e->timeout);
        return;
    }
    if (timeout > 0) {
        uv_update_time(&e->loop);
        uv_timer_start(&e->timeout, wake, (uint64_t)timeout, 0);
    }
    uv_run(&e->loop, UV_RUN_ONCE);
    uv_timer_stop(&e->timeout);
}

int32_t nm_complete(Engine *e) {
    Completion *task = e->first;
    if (!task) return 0;
    e->first = task->next;
    if (!e->first) e->last = NULL;
    JSValue result = JS_Call(e->ctx, task->fn, JS_UNDEFINED, task->argc, task->argv);
    free_task(e->ctx, task);
    if (JS_IsException(result)) exception(e);
    JS_FreeValue(e->ctx, result);
    return 1;
}

int32_t nm_close(Engine *e) {
    if (!e) return 1;
    int rc = e->status;
    dispose(e);
    free(e);
    return rc;
}
