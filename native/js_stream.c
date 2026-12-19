#include "host.h"
#include <stdint.h>

// A JSStream's external handle and counters can outlive its JS owner. Each
// stream owns an opaque QuickJS object, never a JS-visible native address.
typedef struct {
    uint64_t bytes[2];
} JSStreamCounters;

static JSClassID counters_class;
static uv_once_t counters_once = UV_ONCE_INIT;

static void allocate_class(void) {
    JS_NewClassID(&counters_class);
}

static void release(JSRuntime *rt, JSValue value) {
    js_free_rt(rt, JS_GetOpaque(value, counters_class));
}

static JSValue create(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    JSValue value = JS_NewObjectClass(ctx, counters_class);
    if (JS_IsException(value)) return value;
    JSStreamCounters *state = js_mallocz(ctx, sizeof(*state));
    if (!state) {
        JS_FreeValue(ctx, value);
        return JS_EXCEPTION;
    }
    JS_SetOpaque(value, state);
    return value;
}

static JSValue count(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    JSStreamCounters *state = JS_GetOpaque2(ctx, argv[0], counters_class);
    if (!state) return JS_EXCEPTION;
    int direction = JS_ToBool(ctx, argv[1]);
    int64_t amount;
    if (direction < 0 || JS_ToInt64(ctx, &amount, argv[2]) < 0) return JS_EXCEPTION;
    if (amount < 0) return JS_ThrowRangeError(ctx, "Negative stream byte count");
    state->bytes[direction] += (uint64_t)amount;
    return JS_NewFloat64(ctx, (double)state->bytes[direction]);
}

int nm_install_js_stream(JSContext *ctx, JSValueConst host) {
    uv_once(&counters_once, allocate_class);
    const JSClassDef definition = { .class_name = "External", .finalizer = release };
    if (JS_NewClass(JS_GetRuntime(ctx), counters_class, &definition) < 0 ||
        nm_bind(ctx, host, "streamToken", create, 0) < 0 ||
        nm_bind(ctx, host, "streamCount", count, 3) < 0) return -1;
    return 0;
}
