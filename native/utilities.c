// The engine owns the class IDs and call frames. Never return JSStackFrame
// pointers, frame receivers, arguments, functions or proxy targets.
#include "host.h"

const char *nm_qjs_object_kind(JSValueConst value);
JSValue nm_qjs_constructor_name(JSContext *ctx, JSValueConst obj);
JSValue nm_qjs_view_keys(JSContext *ctx, JSValueConst obj, int symbols, int enumerable_only);
JSValue nm_qjs_preview_entries(JSContext *ctx, JSValueConst obj, uint32_t limit, int count);
int nm_qjs_proxy_revoked(JSValueConst obj);
JSValue nm_qjs_call_sites(JSContext *ctx, JSValueConst skip, uint32_t limit);
JSValue nm_qjs_assertion_line(JSContext *ctx);
int nm_qjs_mark_promise_handled(JSContext *ctx, JSValueConst promise);
void nm_qjs_stack_renderer(JSContext *ctx, JSValueConst ctor, JSValueConst renderer,
                           JSValueConst generated);

JSValue nm_set_stack_renderer(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2 || !JS_IsFunction(ctx, argv[0]) || !JS_IsFunction(ctx, argv[1]))
        return JS_ThrowTypeError(ctx, "Expected Error constructor and stack renderer");
    nm_qjs_stack_renderer(ctx, argv[0], argv[1],
                          argc > 2 && JS_IsFunction(ctx, argv[2]) ? argv[2] : JS_UNDEFINED);
    return JS_UNDEFINED;
}

static JSValue object_kind(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    const char *kind = argc ? nm_qjs_object_kind(argv[0]) : NULL;
    return kind ? JS_NewString(ctx, kind) : JS_UNDEFINED;
}

static JSValue constructor_name(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    return argc ? nm_qjs_constructor_name(ctx, argv[0]) : JS_UNDEFINED;
}

static JSValue view_keys(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 3) return JS_UNDEFINED;
    return nm_qjs_view_keys(ctx, argv[0], JS_ToBool(ctx, argv[1]), JS_ToBool(ctx, argv[2]));
}

static JSValue preview_entries(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (!argc) return JS_UNDEFINED;
    uint32_t limit = UINT32_MAX;
    if (argc > 1 && JS_IsNumber(argv[1]) && JS_ToUint32(ctx, &limit, argv[1]) < 0)
        return JS_EXCEPTION;
    return nm_qjs_preview_entries(ctx, argv[0], limit, argc > 1);
}

static JSValue proxy_revoked(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    return JS_NewBool(ctx, argc && nm_qjs_proxy_revoked(argv[0]));
}

typedef struct {
    JSValue backing;
    const uint8_t *data;
    size_t length;
} ByteView;

static int read_view(JSContext *ctx, JSValueConst obj, ByteView *view) {
    size_t offset, size;
    view->backing = JS_GetTypedArrayBuffer(ctx, obj, &offset, &view->length, NULL);
    if (JS_IsException(view->backing)) return -1;
    const uint8_t *data = JS_GetArrayBuffer(ctx, &size, view->backing);
    if (!data && JS_HasException(ctx)) return -1;
    if (offset > size || view->length > size - offset || (view->length && !data)) {
        JS_ThrowRangeError(ctx, "Invalid byte view");
        return -1;
    }
    view->data = data ? data + offset : NULL;
    return 0;
}

// Deliberately lexicographic for Buffer.compare. Shared backing stores can
// also be accessed by a worker, so every read must be an atomic byte load.
static JSValue compare_byte_views(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "Expected two byte views");
    ByteView a = { .backing = JS_UNDEFINED }, b = { .backing = JS_UNDEFINED };
    JSValue result = JS_EXCEPTION;
    if (read_view(ctx, argv[0], &a) < 0 || read_view(ctx, argv[1], &b) < 0)
        goto done;
    size_t count = a.length < b.length ? a.length : b.length;
    int cmp = (a.length > b.length) - (a.length < b.length);
    for (size_t i = 0; i < count; i++) {
        uint8_t x = __atomic_load_n(a.data + i, __ATOMIC_RELAXED);
        uint8_t y = __atomic_load_n(b.data + i, __ATOMIC_RELAXED);
        if (x != y) {
            cmp = x > y ? 1 : -1;
            break;
        }
    }
    result = JS_NewInt32(ctx, cmp);
done:
    JS_FreeValue(ctx, a.backing);
    JS_FreeValue(ctx, b.backing);
    return result;
}

static JSValue call_sites(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    uint32_t limit = 0;
    if (argc < 2 || !JS_IsFunction(ctx, argv[0]))
        return JS_ThrowTypeError(ctx, "Expected a frame boundary and limit");
    if (JS_ToUint32(ctx, &limit, argv[1]) < 0)
        return JS_EXCEPTION;
    return nm_qjs_call_sites(ctx, argv[0], limit);
}

static JSValue assertion_line(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    return nm_qjs_assertion_line(ctx);
}

static JSValue mark_handled(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1 || !nm_qjs_mark_promise_handled(ctx, argv[0]))
        return JS_ThrowTypeError(ctx, "Expected a Promise");
    return JS_UNDEFINED;
}

// Reading a promise through then() adds a reaction, changes rejection
// tracking and schedules jobs. Use the public state APIs for inspection.
// Only return values already available by awaiting this guest promise.
static JSValue promise_state(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_UNDEFINED;
    switch (JS_PromiseState(ctx, argv[0])) {
        case JS_PROMISE_PENDING: return JS_NewString(ctx, "pending");
        case JS_PROMISE_FULFILLED: return JS_NewString(ctx, "fulfilled");
        case JS_PROMISE_REJECTED: return JS_NewString(ctx, "rejected");
        default: return JS_UNDEFINED;
    }
}

static JSValue promise_result(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    return argc ? JS_PromiseResult(ctx, argv[0]) : JS_UNDEFINED;
}

int nm_install_utilities(JSContext *ctx, JSValueConst host) {
    if (nm_bind(ctx, host, "objectKind", object_kind, 1) < 0 ||
        nm_bind(ctx, host, "constructorName", constructor_name, 1) < 0 ||
        nm_bind(ctx, host, "viewKeys", view_keys, 3) < 0 ||
        nm_bind(ctx, host, "previewEntries", preview_entries, 1) < 0 ||
        nm_bind(ctx, host, "proxyRevoked", proxy_revoked, 1) < 0 ||
        nm_bind(ctx, host, "compareByteViews", compare_byte_views, 2) < 0 ||
        nm_bind(ctx, host, "setStackRenderer", nm_set_stack_renderer, 3) < 0 ||
        nm_bind(ctx, host, "callSites", call_sites, 2) < 0 ||
        nm_bind(ctx, host, "assertionLine", assertion_line, 0) < 0 ||
        nm_bind(ctx, host, "promiseState", promise_state, 1) < 0 ||
        nm_bind(ctx, host, "promiseResult", promise_result, 1) < 0 ||
        nm_bind(ctx, host, "markPromiseHandled", mark_handled, 1) < 0)
        return -1;
    return 0;
}
