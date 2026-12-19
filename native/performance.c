// The collector never calls JS. Unreferenced libuv notifications deliver
// real QuickJS collection intervals at the next event loop turn.
#include "host.h"
#include <stdlib.h>

void *nm_qjs_gc_observer(JSRuntime *rt);
void nm_qjs_set_gc_observer(JSRuntime *rt, void *observer);

typedef struct Collection {
    struct Collection *next;
    uint64_t start, elapsed;
    int forced;
} Collection;

typedef struct {
    uv_async_t wake;
    JSContext *ctx;
    JSValue callback;
    Collection *first, *last;
    int forcing;
} Monitor;

uint64_t nm_gc_now(void) {
    return uv_hrtime();
}

void nm_gc_complete(void *opaque, uint64_t start) {
    uint64_t elapsed = uv_hrtime() - start;
    Monitor *monitor = opaque;
    Collection *item = malloc(sizeof(*item));
    if (!item) return;
    *item = (Collection){NULL, start, elapsed, monitor->forcing};
    if (monitor->last) monitor->last->next = item;
    else monitor->first = item;
    monitor->last = item;
    uv_async_send(&monitor->wake);
}

void nm_force_gc(JSContext *ctx) {
    JSRuntime *rt = JS_GetRuntime(ctx);
    Monitor *monitor = nm_qjs_gc_observer(rt);
    if (monitor) monitor->forcing = 1;
    JS_RunGC(rt);
    if (monitor) monitor->forcing = 0;
}

static void deliver(uv_async_t *handle) {
    Monitor *monitor = (Monitor *)handle;
    Collection *item = monitor->first;
    monitor->first = monitor->last = NULL;
    while (item) {
        Collection *next = item->next;
        JSValue args[] = {
            JS_NewFloat64(monitor->ctx, (double)item->start / 1e6),
            JS_NewFloat64(monitor->ctx, (double)item->elapsed / 1e6),
            JS_NewBool(monitor->ctx, item->forced),
        };
        nm_enqueue(monitor->ctx, monitor->callback, 3, args);
        free(item);
        item = next;
    }
}

static void dispose(uv_handle_t *handle) {
    free((Monitor *)handle);
}

void nm_shutdown_performance(JSContext *ctx) {
    JSRuntime *rt = JS_GetRuntime(ctx);
    Monitor *monitor = nm_qjs_gc_observer(rt);
    if (!monitor) return;
    nm_qjs_set_gc_observer(rt, NULL);
    while (monitor->first) {
        Collection *next = monitor->first->next;
        free(monitor->first);
        monitor->first = next;
    }
    JS_FreeValue(ctx, monitor->callback);
    uv_close((uv_handle_t *)&monitor->wake, dispose);
}

static JSValue observe_gc(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    nm_shutdown_performance(ctx);
    if (argc < 1 || !JS_IsFunction(ctx, argv[0])) return JS_UNDEFINED;
    Monitor *monitor = calloc(1, sizeof(*monitor));
    if (!monitor) return JS_ThrowOutOfMemory(ctx);
    int rc = uv_async_init(nm_loop(ctx), &monitor->wake, deliver);
    if (rc < 0) {
        free(monitor);
        return JS_Throw(ctx, nm_error(ctx, rc, "uv_async_init", NULL));
    }
    uv_unref((uv_handle_t *)&monitor->wake);
    monitor->ctx = ctx;
    monitor->callback = JS_DupValue(ctx, argv[0]);
    nm_qjs_set_gc_observer(JS_GetRuntime(ctx), monitor);
    return JS_UNDEFINED;
}

int nm_install_performance(JSContext *ctx, JSValueConst host) {
    return nm_bind(ctx, host, "observeGC", observe_gc, 1);
}
