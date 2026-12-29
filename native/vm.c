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

JSValue nm_qjs_vm_module(JSContext *ctx, JSValueConst self, int argc, JSValueConst *args);
void nm_qjs_vm_module_hook(JSContext *ctx,
    JSValue (*execute)(JSContext *, JSValueConst, uint32_t, JSValueConst), int (*interrupted)(void));
void nm_qjs_vm_import_hook(JSContext *main, JSValue (*hook)(JSContext *, int));
int nm_qjs_vm_tag(JSContext *ctx, JSValueConst fn, int policy, JSAtom filename,
                  int32_t line_offset, int32_t column_offset, int body, JSValueConst loader);
void nm_qjs_vm_context(JSContext *ctx, int policy, JSValueConst loader);
JSValue nm_qjs_vm_compile(JSContext *ctx, const char *source, size_t length,
                          const char *name, int body_start);
JSValue nm_qjs_vm_instantiate(JSContext *ctx, JSValueConst code, JSValueConst extensions);
JSValue nm_qjs_vm_execute(JSContext *ctx, JSValue code, int *line, int *column);
JSValue nm_set_stack_renderer(JSContext *, JSValueConst, int, JSValueConst *);

static JSValue vm_before_import(JSContext *ctx, int policy) {
    JSValue arg = JS_NewInt32(ctx, policy);
    return nm_call(ctx, "vmBeforeImport", 1, &arg);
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

static int vm_interrupted(void) {
    for (Deadline *p = active_deadline; p; p = p->parent)
        if (p->interrupted) return 1;
    return 0;
}

static JSValue vm_execute(JSContext *ctx, JSValueConst code, uint32_t timeout, JSValueConst site) {
    Deadline frame = {uv_hrtime() + (uint64_t)timeout * 1000000, 0, active_deadline};
    if (timeout) active_deadline = &frame;
    int line = 0, column = 0;
    JSValue result = nm_qjs_vm_execute(ctx, JS_DupValue(ctx, code), &line, &column);
    if (timeout) active_deadline = frame.parent;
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
    if (line && JS_IsObject(site) && !nm_worker_cancelled()) {
        JSValue error = JS_GetException(ctx);
        JS_SetPropertyStr(ctx, site, "line", JS_NewInt32(ctx, line));
        JS_SetPropertyStr(ctx, site, "column", JS_NewInt32(ctx, column));
        JS_Throw(ctx, error);
    }
    return result;
}

/* The compiled program is held exclusively by an internal native
 * function. Cache bytes are output-only here: JS_ReadObject must never
 * be called on bytecode supplied by an application. */
static JSValue use_program(JSContext *ctx, JSValueConst self, int argc,
                           JSValueConst *args, int body, JSValue *data) {
    if (!argc) {
        size_t size;
        uint8_t *bytes = JS_WriteObject(ctx, &size, data[0], JS_WRITE_OBJ_BYTECODE);
        if (!bytes) return JS_EXCEPTION;
        JSValue result = JS_NewArrayBufferCopy(ctx, bytes, size);
        js_free(ctx, bytes);
        return result;
    }
    if (body) return nm_qjs_vm_instantiate(ctx, data[0], args[0]);
    uint32_t timeout;
    if (JS_ToUint32(ctx, &timeout, args[0]) < 0) return JS_EXCEPTION;
    return vm_execute(ctx, data[0], timeout, argc > 1 ? args[1] : JS_UNDEFINED);
}

static JSValue vm_compile(JSContext *ctx, JSValueConst self, int argc, JSValueConst *args) {
    if (argc < 6) return JS_ThrowTypeError(ctx, "Missing compilation options");
    int32_t policy, line, column, body;
    if (JS_ToInt32(ctx, &policy, args[2]) < 0 || JS_ToInt32(ctx, &line, args[3]) < 0 ||
        JS_ToInt32(ctx, &column, args[4]) < 0 || JS_ToInt32(ctx, &body, args[5]) < 0)
        return JS_EXCEPTION;
    size_t length;
    const char *source = JS_ToCStringLen(ctx, &length, args[0]);
    if (!source) return JS_EXCEPTION;
    const char *filename = JS_ToCString(ctx, args[1]);
    JSValue code = filename ? nm_qjs_vm_compile(ctx, source, length, filename, body) : JS_EXCEPTION;
    JS_FreeCString(ctx, filename);
    JS_FreeCString(ctx, source);
    if (JS_IsException(code)) return code;
    JSValue program = JS_EXCEPTION;
    if (nm_qjs_vm_tag(ctx, code, policy, JS_ATOM_NULL, line, column, body >= 0,
                      argc > 6 ? args[6] : JS_UNDEFINED) == 0)
        program = JS_NewCFunctionData(ctx, use_program, 0, body >= 0, 1, &code);
    JS_FreeValue(ctx, code);
    return program;
}

/* The interactive evaluator can request a strict script or a global
 * async program without rewriting declarations into an async function. */
static JSValue vm_repl(JSContext *ctx, JSValueConst self, int argc, JSValueConst *args) {
    if (argc < 5) return JS_ThrowTypeError(ctx, "Missing REPL options");
    int compile = JS_ToBool(ctx, args[2]);
    int flags = JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_BACKTRACE_BARRIER;
    if (compile) flags |= JS_EVAL_FLAG_COMPILE_ONLY;
    if (JS_ToBool(ctx, args[3])) flags |= JS_EVAL_FLAG_ASYNC;
    if (JS_ToBool(ctx, args[4])) flags |= JS_EVAL_FLAG_STRICT;
    size_t length;
    const char *source = JS_ToCStringLen(ctx, &length, args[0]);
    if (!source) return JS_EXCEPTION;
    const char *filename = JS_ToCString(ctx, args[1]);
    JSValue result = filename ? JS_Eval(ctx, source, length, filename, flags) : JS_EXCEPTION;
    JS_FreeCString(ctx, filename);
    JS_FreeCString(ctx, source);
    if (compile && !JS_IsException(result)) {
        JS_FreeValue(ctx, result);
        return JS_UNDEFINED;
    }
    return result;
}

void nm_qjs_disallow_dynamic_code(JSContext *ctx);
void nm_qjs_vm_after_evaluate(JSContext *ctx);
int nm_vm_register_global(JSRuntime *rt);
int nm_vm_contextify(JSContext *ctx, JSValueConst sandbox);

static JSValue vm_contextify(JSContext *ctx, JSValueConst self, int argc, JSValueConst *args) {
    if (argc < 1 || !JS_IsObject(args[0])) return JS_ThrowTypeError(ctx, "Invalid sandbox");
    if (nm_vm_contextify(ctx, args[0]) < 0) return JS_EXCEPTION;
    return JS_GetGlobalObject(ctx);
}

static JSValue vm_create(JSContext *ctx, JSValueConst self, int argc, JSValueConst *args) {
    int32_t policy = 1;
    if (argc > 2 && JS_ToInt32(ctx, &policy, args[2]) < 0) return JS_EXCEPTION;
    JSContext *realm = JS_NewContext(JS_GetRuntime(ctx));
    if (!realm) return JS_EXCEPTION;
    JS_SetContextOpaque(realm, JS_GetContextOpaque(ctx));
    nm_qjs_vm_context(realm, policy, argc > 3 ? args[3] : JS_UNDEFINED);
    if (argc && JS_ToBool(ctx, args[0])) nm_qjs_disallow_dynamic_code(realm);
    if (argc > 1 && JS_ToBool(ctx, args[1])) nm_qjs_vm_after_evaluate(realm);
    JSValue value = JS_NewObjectProto(ctx, JS_NULL);
    if (!JS_IsException(value)) {
        if (JS_SetPropertyStr(ctx, value, "global", JS_GetGlobalObject(realm)) < 0 ||
            nm_bind(realm, value, "module", nm_qjs_vm_module, 6) < 0 ||
            nm_bind(realm, value, "compile", vm_compile, 6) < 0 ||
            nm_bind(realm, value, "repl", vm_repl, 5) < 0 ||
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
    nm_qjs_vm_module_hook(ctx, vm_execute, vm_interrupted);
    if (nm_bind(ctx, host, "vmModule", nm_qjs_vm_module, 6) < 0) return -1;
    if (nm_bind(ctx, host, "vmCompile", vm_compile, 6) < 0) return -1;
    if (nm_bind(ctx, host, "vmCreate", vm_create, 2) < 0) return -1;
    return nm_bind(ctx, host, "vmRepl", vm_repl, 5);
}
