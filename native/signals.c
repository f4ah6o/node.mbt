#include "host.h"
#include <stdlib.h>

/* libuv owns the actual signal handler. Only its event-loop callback can
 * enqueue JS work, so no allocator or JS engine API runs in signal context. */
typedef struct {
    uv_signal_t watcher;
    JSContext *ctx;
    JSValue listener;
} SignalWatch;

static void closed(uv_handle_t *handle) {
    SignalWatch *watch = (SignalWatch *)handle;
    JS_FreeValue(watch->ctx, watch->listener);
    free(watch);
}

static void notified(uv_signal_t *handle, int number) {
    SignalWatch *watch = (SignalWatch *)handle;
    JSValue arg = JS_NewInt32(watch->ctx, number);
    nm_enqueue(watch->ctx, watch->listener, 1, &arg);
    JS_FreeValue(watch->ctx, arg);
}

static void stop(uv_handle_t *handle, void *number) {
    if (handle->type != UV_SIGNAL || handle->data != (void *)handle || uv_is_closing(handle)) return;
    SignalWatch *watch = (SignalWatch *)handle;
    if (number && *(int *)number != watch->watcher.signum) return;
    uv_signal_stop(&watch->watcher);
    uv_close(handle, closed);
}

void nm_shutdown_signals(JSContext *ctx) {
    uv_walk(nm_loop(ctx), stop, NULL);
}

static JSValue watch_signal(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    int number;
    if (JS_ToInt32(ctx, &number, argv[0]) < 0) return JS_EXCEPTION;
    if (JS_IsNull(argv[1])) {
        uv_walk(nm_loop(ctx), stop, &number);
        return JS_UNDEFINED;
    }
    SignalWatch *watch = calloc(1, sizeof(*watch));
    if (!watch) return JS_ThrowOutOfMemory(ctx);
    int rc = uv_signal_init(nm_loop(ctx), &watch->watcher);
    if (rc < 0) {
        free(watch);
        return JS_Throw(ctx, nm_error(ctx, rc, "uv_signal_init", NULL));
    }
    watch->watcher.data = watch;
    watch->ctx = ctx;
    watch->listener = JS_DupValue(ctx, argv[1]);
    rc = uv_signal_start(&watch->watcher, notified, number);
    if (rc < 0) {
        uv_close((uv_handle_t *)watch, closed);
        return JS_Throw(ctx, nm_error(ctx, rc, "uv_signal_start", NULL));
    }
    uv_unref((uv_handle_t *)watch);
    return JS_UNDEFINED;
}

static JSValue send_signal(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    int pid, signal;
    if (JS_ToInt32(ctx, &pid, argv[0]) < 0 || JS_ToInt32(ctx, &signal, argv[1]) < 0)
        return JS_EXCEPTION;
    if (pid <= 0) return JS_ThrowRangeError(ctx, "Expected one positive pid");
    int rc = uv_kill(pid, signal);
    if (rc < 0) return JS_Throw(ctx, nm_error(ctx, rc, "kill", NULL));
    return JS_TRUE;
}

int nm_install_signals(JSContext *ctx, JSValueConst host) {
    if (nm_bind(ctx, host, "watchSignal", watch_signal, 2) < 0) return -1;
    return nm_bind(ctx, host, "sendSignal", send_signal, 2);
}
