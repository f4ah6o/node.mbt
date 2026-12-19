// The engine owns the class IDs and call frames. Only primitive metadata and
// source coordinates cross this boundary. Never return JSStackFrame pointers,
// receivers, arguments, functions or proxy targets to the guest.
#include "host.h"

const char *nm_qjs_object_kind(JSValueConst value);
JSValue nm_qjs_constructor_name(JSContext *ctx, JSValueConst obj);
JSValue nm_qjs_call_sites(JSContext *ctx, JSValueConst skip, uint32_t limit);
JSValue nm_qjs_assertion_line(JSContext *ctx);
int nm_qjs_mark_promise_handled(JSContext *ctx, JSValueConst promise);
void nm_qjs_stack_renderer(JSContext *ctx, JSValueConst ctor, JSValueConst renderer);

static JSValue stack_renderer(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    if (argc < 2 || !JS_IsFunction(ctx, argv[0]) || !JS_IsFunction(ctx, argv[1]))
        return JS_ThrowTypeError(ctx, "Expected Error constructor and stack renderer");
    nm_qjs_stack_renderer(ctx, argv[0], argv[1]);
    return JS_UNDEFINED;
}

static JSValue object_kind(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    const char *kind = argc ? nm_qjs_object_kind(argv[0]) : NULL;
    return kind ? JS_NewString(ctx, kind) : JS_UNDEFINED;
}

static JSValue constructor_name(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    return argc ? nm_qjs_constructor_name(ctx, argv[0]) : JS_UNDEFINED;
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

int nm_install_utilities(JSContext *ctx, JSValueConst host) {
    if (nm_bind(ctx, host, "objectKind", object_kind, 1) < 0 ||
        nm_bind(ctx, host, "constructorName", constructor_name, 1) < 0 ||
        nm_bind(ctx, host, "setStackRenderer", stack_renderer, 2) < 0 ||
        nm_bind(ctx, host, "callSites", call_sites, 2) < 0 ||
        nm_bind(ctx, host, "assertionLine", assertion_line, 0) < 0 ||
        nm_bind(ctx, host, "markPromiseHandled", mark_handled, 1) < 0)
        return -1;
    return 0;
}
