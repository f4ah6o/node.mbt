// Generated inside the pinned engine by scripts/quickjs_async.py. The JSContext
// owns the frame, independently for each worker. No process-wide store exists.
#include "host.h"

extern JSValue nm_qjs_async_frame(JSContext *ctx, JSValueConst frame, int replace);

static JSValue async_frame(JSContext *ctx, JSValueConst self,
                           int argc, JSValueConst *argv) {
    return nm_qjs_async_frame(ctx, argc ? argv[0] : JS_UNDEFINED, argc != 0);
}

int nm_install_async_hooks(JSContext *ctx, JSValueConst host) {
    return nm_bind(ctx, host, "asyncFrame", async_frame, 0);
}
