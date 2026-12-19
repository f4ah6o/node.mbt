// Generated inside the pinned engine by scripts/quickjs_async.py. The JSContext
// owns the frame, independently for each worker. No process-wide store exists.
#include "host.h"

extern JSValue nm_qjs_async_frame(JSContext *ctx, JSValueConst frame, int replace);

extern void nm_qjs_resource_factory(JSContext *ctx, JSValueConst factory);

extern void nm_qjs_async_observer(JSContext *ctx, JSValueConst observer, int enabled);

static JSValue run_microtask(JSContext *ctx, int argc, JSValueConst *argv) {
    return JS_Call(ctx, argv[0], JS_UNDEFINED, 0, NULL);
}

static JSValue microtask(JSContext *ctx, JSValueConst self,
                         int argc, JSValueConst *argv) {
    if (!argc || !JS_IsFunction(ctx, argv[0]))
        return JS_ThrowTypeError(ctx, "expected a microtask");
    if (JS_EnqueueJob(ctx, run_microtask, 1, argv) < 0) return JS_EXCEPTION;
    return JS_UNDEFINED;
}

static JSValue async_observer(JSContext *ctx, JSValueConst self,
                              int argc, JSValueConst *argv) {
    if (!argc || !JS_IsFunction(ctx, argv[0]))
        return JS_ThrowTypeError(ctx, "expected a promise observer");
    nm_qjs_async_observer(ctx, argv[0], argc > 1 && JS_ToBool(ctx, argv[1]));
    return JS_UNDEFINED;
}

static JSValue resource_factory(JSContext *ctx, JSValueConst self,
                                int argc, JSValueConst *argv) {
    if (!argc || !JS_IsFunction(ctx, argv[0]))
        return JS_ThrowTypeError(ctx, "expected a resource factory");
    nm_qjs_resource_factory(ctx, argv[0]);
    return JS_UNDEFINED;
}

static JSValue async_frame(JSContext *ctx, JSValueConst self,
                           int argc, JSValueConst *argv) {
    return nm_qjs_async_frame(ctx, argc ? argv[0] : JS_UNDEFINED, argc != 0);
}

int nm_install_async_hooks(JSContext *ctx, JSValueConst host) {
    if (nm_bind(ctx, host, "microtask", microtask, 1) < 0) return -1;
    if (nm_bind(ctx, host, "asyncObserver", async_observer, 2) < 0) return -1;
    if (nm_bind(ctx, host, "resourceFactory", resource_factory, 1) < 0) return -1;
    return nm_bind(ctx, host, "asyncFrame", async_frame, 0);
}
