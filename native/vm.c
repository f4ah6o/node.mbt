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

void nm_qjs_vm_import_hook(JSContext *main, JSValue (*hook)(JSContext *, int));
int nm_qjs_vm_tag(JSContext *ctx, JSValueConst fn, int policy, JSAtom filename,
                  int32_t line_offset, int32_t column_offset);
JSValue nm_qjs_vm_execute(JSContext *ctx, JSValue code, int *line, int *column);
JSValue nm_set_stack_renderer(JSContext *, JSValueConst, int, JSValueConst *);

static JSValue vm_before_import(JSContext *ctx, int policy) {
    JSValue arg = JS_NewInt32(ctx, policy);
    return nm_call(ctx, "vmBeforeImport", 1, &arg);
}

static JSValue vm_configure_function(JSContext *ctx, JSValueConst self,
                                     int argc, JSValueConst *args) {
    int32_t policy;
    if (argc < 3) return JS_ThrowTypeError(ctx, "Missing function arguments");
    if (JS_ToInt32(ctx, &policy, args[1]) < 0) return JS_EXCEPTION;
    int32_t line = 0, column = 0;
    if ((argc > 3 && JS_ToInt32(ctx, &line, args[3]) < 0) ||
        (argc > 4 && JS_ToInt32(ctx, &column, args[4]) < 0)) return JS_EXCEPTION;
    JSAtom filename = JS_ATOM_NULL;
    if (!JS_IsUndefined(args[2])) {
        filename = JS_ValueToAtom(ctx, args[2]);
        if (filename == JS_ATOM_NULL) return JS_EXCEPTION;
    }
    int rc = nm_qjs_vm_tag(ctx, args[0], policy, filename, line, column);
    JS_FreeAtom(ctx, filename);
    return rc < 0 ? JS_EXCEPTION : JS_UNDEFINED;
}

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
    int32_t policy = 0;
    if (argc > 7 && JS_ToInt32(ctx, &policy, args[7]) < 0) return JS_EXCEPTION;
    int32_t line_offset = 0, column_offset = 0;
    if ((argc > 8 && JS_ToInt32(ctx, &line_offset, args[8]) < 0) ||
        (argc > 9 && JS_ToInt32(ctx, &column_offset, args[9]) < 0)) return JS_EXCEPTION;
    size_t length;
    const char *source = JS_ToCStringLen(ctx, &length, args[0]);
    if (!source) return JS_EXCEPTION;
    const char *filename = JS_ToCString(ctx, args[1]);
    if (!filename) {
        JS_FreeCString(ctx, source);
        return JS_EXCEPTION;
    }
    int compile = JS_ToBool(ctx, args[3]);
    int flags = JS_EVAL_TYPE_GLOBAL | ((compile || policy) ? JS_EVAL_FLAG_COMPILE_ONLY : 0);
    // The interactive evaluator can request a strict script or a global
    // async program without rewriting declarations into an async function.
    if (argc > 4 && JS_ToBool(ctx, args[4])) flags |= JS_EVAL_FLAG_ASYNC;
    if (argc > 5 && JS_ToBool(ctx, args[5])) flags |= JS_EVAL_FLAG_STRICT;
    if (argc > 6 && JS_ToBool(ctx, args[6])) flags |= JS_EVAL_FLAG_BACKTRACE_BARRIER;
    Deadline frame = {uv_hrtime() + (uint64_t)timeout * 1000000, 0, active_deadline};
    if (timeout) active_deadline = &frame;
    JSValue result = JS_Eval(ctx, source, length, filename, flags);
    if (policy && !compile && !JS_IsException(result)) {
        if (nm_qjs_vm_tag(ctx, result, policy, JS_ATOM_NULL, line_offset, column_offset) < 0) {
            JS_FreeValue(ctx, result);
            result = JS_EXCEPTION;
        } else {
            int line = 0, column = 0;
            result = nm_qjs_vm_execute(ctx, result, &line, &column);
            if (line && argc > 10 && JS_IsObject(args[10]) && !frame.interrupted) {
                JSValue error = JS_GetException(ctx);
                JS_SetPropertyStr(ctx, args[10], "line", JS_NewInt32(ctx, line));
                JS_SetPropertyStr(ctx, args[10], "column", JS_NewInt32(ctx, column));
                JS_Throw(ctx, error);
            }
        }
    }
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
int nm_vm_register_global(JSRuntime *rt);
int nm_vm_contextify(JSContext *ctx, JSValueConst sandbox);

static JSValue vm_contextify(JSContext *ctx, JSValueConst self, int argc, JSValueConst *args) {
    if (argc < 1 || !JS_IsObject(args[0])) return JS_ThrowTypeError(ctx, "Invalid sandbox");
    if (nm_vm_contextify(ctx, args[0]) < 0) return JS_EXCEPTION;
    return JS_GetGlobalObject(ctx);
}

static JSValue vm_create(JSContext *ctx, JSValueConst self, int argc, JSValueConst *args) {
    JSContext *realm = JS_NewContext(JS_GetRuntime(ctx));
    if (!realm) return JS_EXCEPTION;
    JS_SetContextOpaque(realm, JS_GetContextOpaque(ctx));
    if (argc && JS_ToBool(ctx, args[0])) nm_qjs_disallow_dynamic_code(realm);
    JSValue value = JS_NewObjectProto(ctx, JS_NULL);
    if (!JS_IsException(value)) {
        if (JS_SetPropertyStr(ctx, value, "global", JS_GetGlobalObject(realm)) < 0 ||
            nm_bind(realm, value, "run", vm_eval, 4) < 0 ||
            nm_bind(realm, value, "setStackRenderer", nm_set_stack_renderer, 3) < 0 ||
            nm_bind(realm, value, "contextify", vm_contextify, 1) < 0) {
            JS_FreeValue(ctx, value);
            value = JS_EXCEPTION;
        }
    }
    JS_FreeContext(realm);
    return value;
}

int nm_install_vm(JSContext *ctx, JSValueConst host) {
    if (nm_vm_register_global(JS_GetRuntime(ctx)) < 0) return -1;
    JS_SetInterruptHandler(JS_GetRuntime(ctx), should_interrupt, NULL);
    nm_qjs_vm_import_hook(ctx, vm_before_import);
    if (nm_bind(ctx, host, "vmConfigureFunction", vm_configure_function, 3) < 0) return -1;
    if (nm_bind(ctx, host, "vmCreate", vm_create, 1) < 0) return -1;
    return nm_bind(ctx, host, "vmEval", vm_eval, 4);
}
