// Lifetime check for the engine adaptation, independent of the CLI comparisons.
// Count allocations across JS_FreeRuntime, including the unexecuted-job path.
#include "host.h"
#include <malloc.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

extern int nm_install_async_hooks(JSContext *, JSValueConst);

// This standalone allocator test has no module loader. Fail an accidental
// import explicitly if the engine asks about a previously loaded module.
int nm_import_type(JSContext *ctx, const char *name, JSValueConst attributes, JSAtom *out) {
    JS_ThrowInternalError(ctx, "unexpected module import in allocator test");
    return -1;
}

int nm_cached_import(JSContext *ctx, const char *name, JSValueConst attributes) {
    JS_ThrowInternalError(ctx, "unexpected module import in allocator test");
    return -1;
}

JSValue nm_trace_dynamic_import(JSContext *ctx, JSValueConst promise,
                                JSValueConst specifier, JSValueConst basename) {
    return JS_ThrowInternalError(ctx, "unexpected dynamic import in allocator test");
}

// The isolated runtime never installs the optional performance observer.
// Calling its clock or completion hook here would signal stale runtime data.
uint64_t nm_gc_now(void) { abort(); }
void nm_gc_complete(void *observer, uint64_t start) { abort(); }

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
            "{const outer={id:'outer'}, inner={id:'inner'}, receiver={id:'receiver'};"
            "const events=[];let broken='';asyncFrame(outer);"
            "const scope=resourceScope(function(fn){if(this!==receiver)throw Error('receiver');"
            "if(broken==='lookup')throw broken;return inner},"
            "function(){events.push('before');if(this!==inner||asyncFrame()!==inner)throw Error('before');"
            "if(broken==='before')throw broken},"
            "function(){events.push('after');if(this!==inner)throw Error('after');"
            "if(asyncFrame().id!==(broken==='before'?'inner':'changed'))throw Error('active frame');"
            "if(broken==='after')throw broken});"
            "function callback(a,b){if(this!==outer||asyncFrame()!==inner)throw Error('callback');"
            "asyncFrame({id:'changed'});if(broken==='callback')throw broken;return a+b}"
            "if(scope.call(receiver,callback,outer,2,3)!==5||asyncFrame()!==outer)throw Error('restore');"
            "for(broken of ['lookup','before','callback','after']){"
            "let value;try{scope.call(receiver,callback,outer)}catch(e){value=e}"
            "if(value!==broken||asyncFrame()!==outer)throw Error('failed restore '+broken)}"
            "if(events.join()!==Array(4).fill('before,after').join())throw Error('hooks');"
            "asyncFrame(undefined);}")) return 16;
        if (evaluate(ctx,
            "let closed=[]; resourceFactory(value => () => closed.push(value.id));")) return 7;
        if (evaluate(ctx,
            "for(let i=0;i<5;i++){using a={id:i}, b={id:-i};a.self=a;if(i===1) continue;}"
            "for(using obj of [{id:5}])break;"
            "function early(){using v={id:6};return v.id;}"
            "if(early()!==6||closed.join()!=='0,0,-1,1,-2,2,-3,3,-4,4,5,6')throw Error('using');"
            "for(const text of ['using a={}, b=;', 'using a={}; return [',"
            "'for(using x={}, y=;){}', 'for(using x of []) { if(']){"
            "try{new Function(text);throw Error('invalid using accepted')}catch(e){"
            "if(!(e instanceof SyntaxError))throw e;}}")) return 7;
        if (evaluate(ctx,
            "const phases=[0,0,0,0,0];let observed;"
            "function observe(phase,resource,parent){phases[phase]++;"
            " if(phase===2){const f={v:asyncFrame().v,resource,parent};f.self=f;return f;}}"
            "asyncObserver(observe,true);asyncFrame({v:'task'});"
            "microtask(()=>{observed=asyncFrame().v});")) return 8;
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
                "if(got.join('')!=='aabbccabc'||asyncFrame().v!=='release')throw Error('wrong: '+got);"
                "if(phases[3]!==9||phases[4]!==9||observed!=='task')throw Error('hooks: '+phases);"
                "asyncObserver(()=>{throw Error('observer failure')},true);"
                "const errorTest=new Promise(()=>{});asyncObserver(observe,false);")) return 4;
            if (JS_ExecutePendingJob(rt, NULL) != -1) return 9;
            JSValue exception = JS_GetException(ctx);
            const char *text = JS_ToCString(ctx, exception);
            if (!text || strcmp(text, "Error: observer failure")) return 10;
            JS_FreeCString(ctx, text);
            JS_FreeValue(ctx, exception);
            if (JS_IsJobPending(rt)) return 11;
        }
        if (evaluate(ctx, "const dead=new Promise(()=>{});dead.then(()=>asyncFrame());")) return 5;
        // VM contexts use the same job queue. A job can outlive the
        // external reference to the originating context.
        JSContext *realm = JS_NewContext(rt);
        JSValue secondary = JS_GetGlobalObject(realm);
        if (nm_install_async_hooks(realm, secondary) < 0) return 12;
        JS_FreeValue(realm, secondary);
        if (evaluate(realm,
            "if(asyncFrame().v!=='release')throw Error('missing parent frame');"
            "{using resource={id:7};}"
            "asyncFrame({v:'other realm'});"
            "Promise.resolve().then(()=>asyncFrame().v);")) return 13;
        JS_FreeContext(realm);
        if (evaluate(ctx,
            "if(asyncFrame().v!=='other realm'||closed.at(-1)!==7)throw Error('lost child frame');")) return 14;
        if (trial % 2 == 0) {
            while (JS_IsJobPending(rt)) {
                if (JS_ExecutePendingJob(rt, NULL) < 0) return 15;
            }
        }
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
