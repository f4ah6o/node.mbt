// Lifetime check for the engine adaptation, independent of the CLI comparisons.
// Count allocations across JS_FreeRuntime, including the unexecuted-job path.
#include "host.h"
#include <malloc.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

extern int nm_install_async_hooks(JSContext *, JSValueConst);

int nm_bind(JSContext *ctx, JSValueConst host, const char *name, JSCFunction *fn, int arity) {
    JSValue entry = JS_NewCFunction(ctx, fn, name, arity);
    return JS_SetPropertyStr(ctx, host, name, entry) < 0 ? -1 : 0;
}

static size_t usable(const void *p) { return malloc_usable_size((void *)p); }

static void *allocate(JSMallocState *s, size_t size) {
    if (!size || size > s->malloc_limit - s->malloc_size) return NULL;
    void *ptr = malloc(size);
    if (ptr) {
        (*(size_t *)s->opaque)++;
        s->malloc_count++;
        s->malloc_size += usable(ptr);
    }
    return ptr;
}

static void release(JSMallocState *s, void *ptr) {
    if (!ptr) return;
    (*(size_t *)s->opaque)--;
    s->malloc_count--;
    s->malloc_size -= usable(ptr);
    free(ptr);
}

static void *resize(JSMallocState *s, void *ptr, size_t size) {
    if (!ptr) return allocate(s, size);
    if (!size) {
        release(s, ptr);
        return NULL;
    }
    size_t old = usable(ptr);
    if (size > s->malloc_limit - (s->malloc_size - old)) return NULL;
    void *next = realloc(ptr, size);
    if (next) s->malloc_size = s->malloc_size - old + usable(next);
    return next;
}

static int evaluate(JSContext *ctx, const char *script) {
    JSValue result = JS_Eval(ctx, script, strlen(script), "frame-check", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(result)) {
        JSValue ex = JS_GetException(ctx);
        const char *text = JS_ToCString(ctx, ex);
        fprintf(stderr, "error: %s\n", text);
        JS_FreeCString(ctx, text);
        JS_FreeValue(ctx, ex);
        return 1;
    }
    JS_FreeValue(ctx, result);
    return 0;
}

int main(void) {
    const JSMallocFunctions memory = { allocate, release, resize, usable };
    for (int trial = 0; trial < 20; trial++) {
        size_t count = 0;
        JSRuntime *rt = JS_NewRuntime2(&memory, &count);
        JSContext *ctx = JS_NewContext(rt);
        JSValue global = JS_GetGlobalObject(ctx);
        if (nm_install_async_hooks(ctx, global) < 0) return 1;
        JS_FreeValue(ctx, global);
        if (evaluate(ctx,
            "let release;const p=new Promise(r=>release=r);const got=[];"
            "for(const n of ['a','b','c']){const s={v:n};s.identity=s;asyncFrame(s);"
            " (async()=>{await p;got.push(asyncFrame().v);await 0;got.push(asyncFrame().v);})();"
            " p.then(()=>got.push(asyncFrame().v));}"
            "asyncFrame({v:'release'});release();")) return 2;
        if (trial % 2 == 0) {
            for (int j = 0; JS_IsJobPending(rt); j++) {
                if (j > 50 || JS_ExecutePendingJob(rt, NULL) < 0) return 3;
            }
            if (evaluate(ctx,
                "if(got.join('')!=='aabbccabc'||asyncFrame().v!=='release')throw Error('wrong: '+got)")) return 4;
        }
        if (evaluate(ctx, "const dead=new Promise(()=>{});dead.then(()=>asyncFrame());")) return 5;
        JS_RunGC(rt);
        JS_FreeContext(ctx);
        JS_FreeRuntime(rt);
        if (count != 0) {
            fprintf(stderr, "Remaining QuickJS allocations after trial %d: %zu\n", trial, count);
            return 6;
        }
    }
    puts("20 fresh runtimes including pending and drained jobs; 0 outstanding QuickJS allocations");
    return 0;
}
