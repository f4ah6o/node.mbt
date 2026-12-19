/* QuickJS contexts share heap ownership within a single runtime but have
 * independent intrinsic objects, global bindings and lexical environments.
 * The returned functions hold their realm through QuickJS's own GC edges. */
#include "host.h"
#include <stdint.h>
#include <stdio.h>

typedef struct Deadline {
    uint64_t expires;
    int interrupted;
    struct Deadline *parent;
} Deadline;

static _Thread_local Deadline *active_deadline;

static int should_interrupt(JSRuntime *runtime, void *opaque) {
    if (nm_worker_cancelled()) return 1;
    if (!active_deadline) return 0;
    uint64_t now = uv_hrtime();
    for (Deadline *p = active_deadline; p; p = p->parent) {
        if (now >= p->expires) {
            p->interrupted = 1;
            return 1;
        }
    }
    return 0;
}

static JSValue vm_eval(JSContext *ctx, JSValueConst self, int argc, JSValueConst *args) {
    if (argc < 4) return JS_ThrowTypeError(ctx, "Missing Script arguments");
    uint32_t timeout = 0;
    if (JS_ToUint32(ctx, &timeout, args[2]) < 0) return JS_EXCEPTION;
    size_t length;
    const char *source = JS_ToCStringLen(ctx, &length, args[0]);
    if (!source) return JS_EXCEPTION;
    const char *filename = JS_ToCString(ctx, args[1]);
    if (!filename) {
        JS_FreeCString(ctx, source);
        return JS_EXCEPTION;
    }
    int compile = JS_ToBool(ctx, args[3]);
    int flags = JS_EVAL_TYPE_GLOBAL | (compile ? JS_EVAL_FLAG_COMPILE_ONLY : 0);
    // The interactive evaluator can request a strict script or a global
    // async program without rewriting declarations into an async function.
    if (argc > 4 && JS_ToBool(ctx, args[4])) flags |= JS_EVAL_FLAG_ASYNC;
    if (argc > 5 && JS_ToBool(ctx, args[5])) flags |= JS_EVAL_FLAG_STRICT;
    if (argc > 6 && JS_ToBool(ctx, args[6])) flags |= JS_EVAL_FLAG_BACKTRACE_BARRIER;
    Deadline frame = {uv_hrtime() + (uint64_t)timeout * 1000000, 0, active_deadline};
    if (timeout) active_deadline = &frame;
    JSValue result = JS_Eval(ctx, source, length, filename, flags);
    if (timeout) active_deadline = frame.parent;
    JS_FreeCString(ctx, filename);
    JS_FreeCString(ctx, source);
    if (frame.interrupted && !nm_worker_cancelled()) {
        JS_FreeValue(ctx, result);
        if (JS_HasException(ctx)) JS_FreeValue(ctx, JS_GetException(ctx));
        JS_SetUncatchableException(ctx, 0);
        JSValue e = JS_NewError(ctx);
        char text[90];
        snprintf(text, sizeof(text), "Script execution timed out after %ums", timeout);
        JS_DefinePropertyValueStr(ctx, e, "message", JS_NewString(ctx, text),
                                  JS_PROP_CONFIGURABLE | JS_PROP_WRITABLE);
        JS_SetPropertyStr(ctx, e, "code", JS_NewString(ctx, "ERR_SCRIPT_EXECUTION_TIMEOUT"));
        return JS_Throw(ctx, e);
    }
    if (compile && !JS_IsException(result)) {
        JS_FreeValue(ctx, result);
        return JS_UNDEFINED;
    }
    return result;
}

void nm_qjs_disallow_dynamic_code(JSContext *ctx);

static JSValue vm_create(JSContext *ctx, JSValueConst self, int argc, JSValueConst *args) {
    JSContext *realm = JS_NewContext(JS_GetRuntime(ctx));
    if (!realm) return JS_EXCEPTION;
    JS_SetContextOpaque(realm, JS_GetContextOpaque(ctx));
    if (argc && JS_ToBool(ctx, args[0])) nm_qjs_disallow_dynamic_code(realm);
    JSValue value = JS_NewObjectProto(ctx, JS_NULL);
    if (!JS_IsException(value)) {
        JSValue global = JS_GetGlobalObject(realm);
        JSValue run = JS_NewCFunction(realm, vm_eval, "runInContext", 4);
        int rc = JS_SetPropertyStr(ctx, value, "global", global);
        if (JS_IsException(run) || JS_SetPropertyStr(ctx, value, "run", run) < 0 || rc < 0) {
            JS_FreeValue(ctx, value);
            value = JS_EXCEPTION;
        }
    }
    JS_FreeContext(realm);
    return value;
}

int nm_install_vm(JSContext *ctx, JSValueConst host) {
    JS_SetInterruptHandler(JS_GetRuntime(ctx), should_interrupt, NULL);
    if (nm_bind(ctx, host, "vmCreate", vm_create, 1) < 0) return -1;
    return nm_bind(ctx, host, "vmEval", vm_eval, 4);
}
