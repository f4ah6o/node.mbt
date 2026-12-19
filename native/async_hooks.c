// Generated inside the pinned engine by scripts/quickjs_async.py. The JSRuntime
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

// Calling a user callback through a chain of JS wrappers consumes several
// QuickJS interpreter frames per level of a nested resource. Keep the lookup
// and both hook notifications in JS, but retain only this C frame across the
// callback. Restore the original frame even if a hook or the callback throws.
static JSValue invoke_resource(JSContext *ctx, JSValueConst self,
                               int argc, JSValueConst *argv, int magic, JSValue *data) {
    JSValue context = JS_Call(ctx, data[0], self, argc > 0 ? 1 : 0, argv);
    if (JS_IsException(context)) return JS_EXCEPTION;
    JSValue previous = nm_qjs_async_frame(ctx, context, 1);
    // Pass the context as the hook receiver, keeping its address out of
    // the arguments array and off the nested resource's callback stack.
    JSValue before = JS_Call(ctx, data[1], context, 0, NULL);
    JSValue result = JS_EXCEPTION;
    if (!JS_IsException(before)) {
        JS_FreeValue(ctx, before);
        result = JS_Call(ctx, argc > 0 ? argv[0] : JS_UNDEFINED,
                         argc > 1 ? argv[1] : JS_UNDEFINED,
                         argc > 2 ? argc - 2 : 0, argc > 2 ? argv + 2 : NULL);
    }
    int failed = JS_IsException(result);
    JSValue exception = failed ? JS_GetException(ctx) : JS_UNDEFINED;
    JSValue after = JS_Call(ctx, data[2], context, 0, NULL);
    JS_FreeValue(ctx, nm_qjs_async_frame(ctx, previous, 1));
    JS_FreeValue(ctx, previous);
    JS_FreeValue(ctx, context);
    if (JS_IsException(after)) {
        JS_FreeValue(ctx, result);
        JS_FreeValue(ctx, exception);
        return JS_EXCEPTION;
    }
    JS_FreeValue(ctx, after);
    return failed ? JS_Throw(ctx, exception) : result;
}

static JSValue resource_scope(JSContext *ctx, JSValueConst self,
                              int argc, JSValueConst *argv) {
    if (argc != 3 || !JS_IsFunction(ctx, argv[0]) ||
        !JS_IsFunction(ctx, argv[1]) || !JS_IsFunction(ctx, argv[2]))
        return JS_ThrowTypeError(ctx, "expected resource lookup and hooks");
    // The callback checks argc itself. A nonzero native arity would force
    // an extra argument buffer for every runInAsyncScope(fn) invocation.
    return JS_NewCFunctionData(ctx, invoke_resource, 0, 0, 3, argv);
}

int nm_install_async_hooks(JSContext *ctx, JSValueConst host) {
    if (nm_bind(ctx, host, "microtask", microtask, 1) < 0) return -1;
    if (nm_bind(ctx, host, "asyncObserver", async_observer, 2) < 0) return -1;
    if (nm_bind(ctx, host, "resourceFactory", resource_factory, 1) < 0) return -1;
    if (nm_bind(ctx, host, "resourceScope", resource_scope, 3) < 0) return -1;
    return nm_bind(ctx, host, "asyncFrame", async_frame, 0);
}
