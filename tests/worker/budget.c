// Compile against the generated engine, not the downloaded source. This test
// reads the GC threshold internally; no diagnostic globals are exposed to JS.
#include "quickjs.c"

// This standalone engine probe evaluates scripts only. It intentionally
// has no module loader or module cache.
int nm_import_type(JSContext *ctx, const char *name, JSValueConst attributes, JSAtom *out) { abort(); }
int nm_cached_import(JSContext *ctx, const char *name, JSValueConst attributes) {
    abort();
}

JSValue nm_trace_dynamic_import(JSContext *ctx, JSValueConst promise,
                                JSValueConst specifier, JSValueConst parent) {
    return JS_ThrowInternalError(ctx, "Unexpected dynamic import while measuring GC thresholds");
}

// No performance observer is registered on this isolated runtime.
// A GC pass must leave optional observation hooks untouched.
uint64_t nm_gc_now(void) { abort(); }
void nm_gc_complete(void *observer, uint64_t start) { abort(); }

static int exhausted;

static void oom(void) {
    exhausted++;
}

int main(void) {
    const size_t mib = 1024 * 1024;
    JSRuntime *rt = JS_NewRuntime();
    assert(rt);
    JSContext *ctx = JS_NewContext(rt);
    assert(ctx);
    const size_t before = rt->malloc_gc_threshold;
    nm_qjs_worker_budget(rt, 8 * mib, 64 * mib, oom);
    assert(rt->malloc_gc_threshold <= before);
    assert(rt->malloc_ctx.malloc_state.malloc_limit == 64 * mib);
    // Retain enough memory that the normal half-heap growth step exceeds
    // the budget, then cross another collection boundary with a live heap.
    const char *code = "new ArrayBuffer(20 * 1024 * 1024)";
    JSValue retained[2];
    for (int i = 0; i < 2; i++) {
        retained[i] = JS_Eval(ctx, code, strlen(code), "growth", JS_EVAL_TYPE_GLOBAL);
        assert(!JS_IsException(retained[i]));
        JSValue obj = JS_NewObject(ctx);
        assert(!JS_IsException(obj));
        size_t live = rt->malloc_ctx.malloc_state.malloc_size;
        size_t trigger = rt->malloc_gc_threshold;
        printf("live=%zu trigger=%zu budget=%zu\n", live, trigger, 8 * mib);
        assert(live / 2 > 8 * mib);
        assert(trigger > live && trigger - live <= 8 * mib);
        JS_FreeValue(ctx, obj);
    }
    assert(!exhausted);
    const char *oversize = "new ArrayBuffer(32 * 1024 * 1024)";
    JSValue failed = JS_Eval(ctx, oversize, strlen(oversize), "oversize", JS_EVAL_TYPE_GLOBAL);
    assert(JS_IsException(failed) && exhausted);
    printf("limit=%zu oom=%d\n", rt->malloc_ctx.malloc_state.malloc_limit, exhausted);
    JS_FreeValue(ctx, JS_GetException(ctx));
    for (int i = 0; i < 2; i++) JS_FreeValue(ctx, retained[i]);
    JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
    return 0;
}
